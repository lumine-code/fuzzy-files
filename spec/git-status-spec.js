const path = require("node:path");
const { Emitter } = require("lumine");

describe("fuzzy-files Git colors", () => {
  let host, model, editor, items, events, repository, statuses, registered, snapshot;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    const root = path.join(__dirname, "fixtures", "tests");
    items = ["test-file.js", "test-file.html", "test-file.vue"].map((fPath) => {
      const aPath = path.join(root, fPath);
      return { id: aPath, aPath, pPath: root, fPath, distance: 1 };
    });
    const main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    spyOn(main, "loadListSource").and.resolveTo({ items });
    events = new Emitter();
    registered = true;
    snapshot = { initialized: true };
    statuses = new Map();
    repository = {
      getWorkingDirectory: () => root,
      getStatusSnapshot: () => snapshot,
      getPathStatusSummary: (file) => statuses.get(file),
      isPathIgnoredCached: (file) => Boolean(statuses.get(file)?.ignored),
      onDidChangeStatusSnapshot: jasmine.createSpy().and.callFake((fn) => events.on("status", fn)),
    };
    spyOn(lumine.repositories, "getForPath").and.callFake((file) =>
      registered && file?.startsWith(root + path.sep) ? repository : null,
    );
    spyOn(lumine.repositories, "onDidChange").and.callFake((fn) => events.on("routing", fn));
    host = main.ensureFinder();
    model = host.getModel();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
    events.dispose();
    editor?.destroy();
    editor = null;
  });

  function label(item) {
    return Array.from(model.getElement().querySelectorAll(".primary-text")).find((element) =>
      element.textContent.endsWith(item.fPath),
    );
  }

  function publishStatus() {
    snapshot = { initialized: true };
    events.emit("status", snapshot);
  }

  it("reuses colors on selection changes and checks for a new snapshot on reopen", async () => {
    statuses.set(items[0].aPath, { modified: true, staged: true });
    statuses.set(items[1].aPath, { added: true });
    await host.show();
    const lookup = spyOn(lumine.repositories, "getBufferStatusSummary").and.callThrough();
    await model.selectItem(items[1]);
    await model.selectItem(items[0]);
    expect(label(items[0])).toHaveClass("status-staged");
    expect(label(items[1])).toHaveClass("status-added");
    expect(lookup).not.toHaveBeenCalled();
    host.hide();
    await host.show();
    expect(lookup).not.toHaveBeenCalled();
    host.hide();
    statuses.clear();
    publishStatus();
    await host.show();
    expect(label(items[0])).not.toHaveClass("status-staged");
    expect(label(items[0])).not.toHaveClass("status-modified");
    expect(label(items[1])).not.toHaveClass("status-added");
  });

  it("recolors selected and matched paths in place as the snapshot changes", async () => {
    snapshot = { initialized: false };
    await host.show({ query: "test" });
    await model.selectItem(items[0]);
    const text = label(items[0]);
    const match = text.querySelector(".character-match");
    expect(match).not.toBeNull();
    expect(text.closest("li")).toHaveClass("selected");
    expect(text).not.toHaveClass("status-modified");
    expect(repository.onDidChangeStatusSnapshot).toHaveBeenCalledTimes(1);

    statuses.set(items[0].aPath, { modified: true, staged: true });
    statuses.set(items[1].aPath, { added: true });
    statuses.set(items[2].aPath, { ignored: true });
    publishStatus();
    await flushMicrotasks();
    expect(text).toHaveClass("status-modified");
    expect(text).toHaveClass("status-staged");
    expect(label(items[1])).toHaveClass("status-added");
    expect(label(items[2])).toHaveClass("status-ignored");

    statuses.set(items[0].aPath, { conflicted: true });
    statuses.set(items[1].aPath, { added: true, staged: true, unstaged: true });
    statuses.delete(items[2].aPath);
    publishStatus();
    await flushMicrotasks();
    expect(label(items[0])).toBe(text);
    expect(text.querySelector(".character-match")).toBe(match);
    expect(text.closest("li")).toHaveClass("selected");
    expect(text).toHaveClass("status-conflicted");
    expect(text).not.toHaveClass("status-modified");
    expect(text).not.toHaveClass("status-staged");
    expect(label(items[1])).not.toHaveClass("status-staged");
    expect(label(items[2])).not.toHaveClass("status-ignored");
  });

  it("follows the window Git color toggle without losing match highlights", async () => {
    statuses.set(items[0].aPath, { modified: true });
    await host.show({ query: "js" });
    const text = label(items[0]);
    const match = text.querySelector(".character-match");
    const disabled = document.body.classList.contains("git-colorize-disabled");
    try {
      document.body.classList.remove("git-colorize-disabled");
      text.style.setProperty("--text-color-modified", "rgb(222, 125, 10)");
      const highlight = getComputedStyle(match).color;
      expect(getComputedStyle(text).color).toBe("rgb(222, 125, 10)");
      await lumine.commands.dispatch(lumine.workspace.getElement(), "git:colorize-toggle");
      expect(getComputedStyle(text).color).not.toBe("rgb(222, 125, 10)");
      expect(getComputedStyle(match).color).toBe(highlight);
    } finally {
      document.body.classList.toggle("git-colorize-disabled", disabled);
    }
  });

  it("includes unsaved edits and restores the staged color after undo", async () => {
    editor = await lumine.workspace.open(items[0].aPath);
    statuses.set(items[0].aPath, { modified: true, staged: true });
    editor.insertText("changed");
    await host.show();
    const text = label(items[0]);
    expect(text).toHaveClass("status-modified");
    expect(text).not.toHaveClass("status-staged");
    editor.undo();
    await flushMicrotasks();
    expect(text).toHaveClass("status-staged");
    statuses.clear();
    publishStatus();
    await flushMicrotasks();
    expect(text).not.toHaveClass("status-modified");
    editor.insertText("another edit");
    await flushMicrotasks();
    expect(text).toHaveClass("status-modified");
    host.hide();
    editor.undo();
    await host.show();
    expect(label(items[0])).not.toHaveClass("status-modified");
  });

  it("tracks repository ownership and releases subscriptions with the results and host", async () => {
    registered = false;
    statuses.set(items[0].aPath, { added: true, staged: true });
    await host.show();
    expect(repository.onDidChangeStatusSnapshot).not.toHaveBeenCalled();
    registered = true;
    events.emit("routing");
    await flushMicrotasks();
    expect(label(items[0])).toHaveClass("status-added");
    expect(label(items[0])).toHaveClass("status-staged");
    const subscription = repository.onDidChangeStatusSnapshot.calls.mostRecent().returnValue;
    spyOn(subscription, "dispose").and.callThrough();
    await model.setQuery("no-such-result");
    expect(subscription.dispose).toHaveBeenCalled();
    await model.setQuery("js");
    const next = repository.onDidChangeStatusSnapshot.calls.mostRecent().returnValue;
    spyOn(next, "dispose").and.callThrough();
    host.hide();
    expect(next.dispose).toHaveBeenCalled();
    await host.show();
    expect(label(items[0])).toHaveClass("status-added");
    registered = false;
    events.emit("routing");
    await flushMicrotasks();
    expect(label(items[0])).not.toHaveClass("status-added");
    expect(label(items[0])).not.toHaveClass("status-staged");
  });
});
