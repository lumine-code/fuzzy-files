const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");

describe("fuzzy-files Git colors", () => {
  let host, model, editor, items, events, repository, statuses, registered, snapshot;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const root = path.join(__dirname, "../../spec", "fixtures", "tests");
    items = ["test-file.js", "test-file.html", "test-file.vue"].map((fPath) => {
      const aPath = path.join(root, fPath);
      return { id: aPath, aPath, pPath: root, fPath, distance: 1 };
    });
    const main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    const loadListSourceResult = { items };
    t.mock.method(main, "loadListSource", async () => loadListSourceResult);
    events = new Emitter();
    registered = true;
    snapshot = { initialized: true };
    statuses = new Map();
    repository = {
      getWorkingDirectory: () => root,
      getStatusSnapshot: () => snapshot,
      getPathStatusSummary: (file) => statuses.get(file),
      isPathIgnoredCached: (file) => Boolean(statuses.get(file)?.ignored),
      onDidChangeStatusSnapshot: t.mock.fn((fn) => events.on("status", fn)),
    };
    t.mock.method(lumine.repositories, "getForPath", (file) =>
      registered && file?.startsWith(root + path.sep) ? repository : null,
    );
    t.mock.method(lumine.repositories, "onDidChange", (fn) => events.on("routing", fn));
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

  it("reuses colors on selection changes and checks for a new snapshot on reopen", async (t) => {
    statuses.set(items[0].aPath, { modified: true, staged: true });
    statuses.set(items[1].aPath, { added: true });
    await host.show();
    const lookup = t.mock.method(lumine.repositories, "getBufferStatusSummary");
    await model.selectItem(items[1]);
    await model.selectItem(items[0]);
    assert.ok(label(items[0]).classList.contains("status-staged"));
    assert.ok(label(items[1]).classList.contains("status-added"));
    assert.equal(lookup.mock.callCount(), 0);
    host.hide();
    await host.show();
    assert.equal(lookup.mock.callCount(), 0);
    host.hide();
    statuses.clear();
    publishStatus();
    await host.show();
    assert.ok(!label(items[0]).classList.contains("status-staged"));
    assert.ok(!label(items[0]).classList.contains("status-modified"));
    assert.ok(!label(items[1]).classList.contains("status-added"));
  });

  it("recolors selected and matched paths in place as the snapshot changes", async () => {
    snapshot = { initialized: false };
    await host.show({ query: "test" });
    await model.selectItem(items[0]);
    const text = label(items[0]);
    const match = text.querySelector(".character-match");
    assert.notEqual(match, null);
    assert.ok(text.closest("li").classList.contains("selected"));
    assert.ok(!text.classList.contains("status-modified"));
    assert.equal(repository.onDidChangeStatusSnapshot.mock.callCount(), 1);

    statuses.set(items[0].aPath, { modified: true, staged: true });
    statuses.set(items[1].aPath, { added: true });
    statuses.set(items[2].aPath, { ignored: true });
    publishStatus();
    await flushMicrotasks();
    assert.ok(text.classList.contains("status-modified"));
    assert.ok(text.classList.contains("status-staged"));
    assert.ok(label(items[1]).classList.contains("status-added"));
    assert.ok(label(items[2]).classList.contains("status-ignored"));

    statuses.set(items[0].aPath, { conflicted: true });
    statuses.set(items[1].aPath, { added: true, staged: true, unstaged: true });
    statuses.delete(items[2].aPath);
    publishStatus();
    await flushMicrotasks();
    assert.equal(label(items[0]), text);
    assert.equal(text.querySelector(".character-match"), match);
    assert.ok(text.closest("li").classList.contains("selected"));
    assert.ok(text.classList.contains("status-conflicted"));
    assert.ok(!text.classList.contains("status-modified"));
    assert.ok(!text.classList.contains("status-staged"));
    assert.ok(!label(items[1]).classList.contains("status-staged"));
    assert.ok(!label(items[2]).classList.contains("status-ignored"));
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
      assert.equal(getComputedStyle(text).color, "rgb(222, 125, 10)");
      await lumine.commands.dispatch(lumine.workspace.getElement(), "git:colorize-toggle");
      assert.notEqual(getComputedStyle(text).color, "rgb(222, 125, 10)");
      assert.equal(getComputedStyle(match).color, highlight);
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
    assert.ok(text.classList.contains("status-modified"));
    assert.ok(!text.classList.contains("status-staged"));
    editor.undo();
    await flushMicrotasks();
    assert.ok(text.classList.contains("status-staged"));
    statuses.clear();
    publishStatus();
    await flushMicrotasks();
    assert.ok(!text.classList.contains("status-modified"));
    editor.insertText("another edit");
    await flushMicrotasks();
    assert.ok(text.classList.contains("status-modified"));
    host.hide();
    editor.undo();
    await host.show();
    assert.ok(!label(items[0]).classList.contains("status-modified"));
  });

  it("tracks repository ownership and releases subscriptions with the results and host", async (t) => {
    registered = false;
    statuses.set(items[0].aPath, { added: true, staged: true });
    await host.show();
    assert.equal(repository.onDidChangeStatusSnapshot.mock.callCount(), 0);
    registered = true;
    events.emit("routing");
    await flushMicrotasks();
    assert.ok(label(items[0]).classList.contains("status-added"));
    assert.ok(label(items[0]).classList.contains("status-staged"));
    const subscription = repository.onDidChangeStatusSnapshot.mock.calls.at(-1).result;
    t.mock.method(subscription, "dispose");
    await model.setQuery("no-such-result");
    assert.ok(subscription.dispose.mock.callCount() > 0);
    await model.setQuery("js");
    const next = repository.onDidChangeStatusSnapshot.mock.calls.at(-1).result;
    t.mock.method(next, "dispose");
    host.hide();
    assert.ok(next.dispose.mock.callCount() > 0);
    await host.show();
    assert.ok(label(items[0]).classList.contains("status-added"));
    registered = false;
    events.emit("routing");
    await flushMicrotasks();
    assert.ok(!label(items[0]).classList.contains("status-added"));
    assert.ok(!label(items[0]).classList.contains("status-staged"));
  });
});
