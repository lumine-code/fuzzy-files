const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("fuzzy-files standard opening gestures", () => {
  let owner, host, model, items, scratch, alphaPath, betaPath, leases, external, open;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "fuzzy-files-gestures-")),
    );
    alphaPath = path.join(scratch, "Alpha.txt");
    betaPath = path.join(scratch, "Beta.txt");
    fs.writeFileSync(alphaPath, "Alpha content\n");
    fs.writeFileSync(betaPath, "Beta content\n");
    leases = new CompositeDisposable();
    const main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    owner = main;
    items = [alphaPath, betaPath].map((aPath) => ({
      id: aPath,
      aPath,
      pPath: scratch,
      fPath: path.basename(aPath),
      distance: 1,
    }));
    const loadListSourceResult = { items };
    t.mock.method(owner, "loadListSource", async () => loadListSourceResult);
    host = owner.ensureFinder();
    external = {
      openExternal: t.mock.fn(async () => ""),
      showInFolder: t.mock.fn(async () => ""),
    };
    leases.add(lumine.packages.serviceHub.provide("open-external", "1.0.0", external));
    t.mock.method(lumine.application, "openWindow", async () => {});
    open = t.mock.method(lumine.workspace, "open");
    model = host.getModel();
    await host.show();
    await model.selectItem(items[0]);
  });

  afterEach(async () => {
    leases.dispose();
    await lumine.packages.deactivatePackage("fuzzy-files");
    await host.destroy();
    for (const editor of lumine.workspace.getTextEditors()) {
      if (editor.getPath()?.startsWith(scratch + path.sep)) editor.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Gesture fixture escaped the private temporary directory");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function targetRow(item) {
    const id = model.getItemId(item);
    const index = model.getDisplayedItems().findIndex((current) => model.getItemId(current) === id);
    return model.getElement().querySelectorAll('[role="option"]')[index];
  }

  function nextAction() {
    return new Promise((resolve) => {
      const lease = model.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
  }

  async function click(item, modifiers) {
    const finished = nextAction();
    targetRow(item)
      .querySelector(".primary-line")
      .dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          ...modifiers,
        }),
      );
    const result = await finished;
    await flushMicrotasks();
    return result;
  }

  function chooser(t, listener = t.mock.fn(async () => {})) {
    leases.add(lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: listener }));
    return listener;
  }

  it("opens repeated selections in its captured pane and retains its query", async () => {
    const pane = host.window.getEditorContainer().getActivePane();
    await model.runAction("select-list:toggle-keep-open");
    await model.setQuery("txt");
    const otherPane = pane.splitRight();
    otherPane.activate();
    for (const item of items) {
      await model.selectItem(item);
      await model.confirmSelection();
      assert.equal(host.isVisible(), true);
      assert.equal(model.getQuery(), "txt");
      assert.equal(pane.getActiveItem().getPath(), item.aPath);
      assert.equal(open.mock.calls.at(-1).arguments[1].pane, pane);
    }
    host.cancel();
    assert.equal(owner.finders.get(host.window).opening, null);
  });

  it("Alt-clicks the clicked row into Launcher without invoking the ordinary action", async (t) => {
    const choose = chooser(t);
    const pane = host.window.getEditorContainer().getActivePane();
    const result = await click(items[1], { altKey: true });
    assert.equal(result.status, "success");
    assert.equal(result.command, "fuzzy-files:choose-opener");
    assert.deepEqual(
      choose.mock.calls.map((call) => call.arguments),
      [[{ path: betaPath, pane }]],
    );
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(external.openExternal.mock.callCount(), 0);
  });

  it("opens the selected item chooser through Alt-Enter", async (t) => {
    const choose = chooser(t);
    await model.selectItem(items[1]);
    const finished = nextAction();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: model.getQueryEditor().getElement() });
    lumine.keymaps.handleKeyboardEvent(event);
    const result = await finished;
    assert.equal(result.command, "fuzzy-files:choose-opener");
    assert.equal(choose.mock.callCount(), 1);
    assert.equal(choose.mock.calls.at(-1).arguments[0].path, betaPath);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("keeps the finder's opening pane when another pane becomes active before Alt-click", async () => {
    const nativeChooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    const openingPane = host.window.getEditorContainer().getActivePane();
    const otherPane = openingPane.splitRight();
    otherPane.activate();
    assert.equal(host.window.getEditorContainer().getActivePane(), otherPane);
    try {
      const result = await click(items[1], { altKey: true });
      assert.equal(result.status, "success");
      const child = nativeChooser.pickers.get(host.window);
      assert.equal(child.context.path, betaPath);
      assert.equal(child.context.pane, openingPane);
      await child.host.getModel().selectItemById("text-editor");
      assert.equal((await child.host.getModel().confirmSelection()).status, "success");
      const editor = openingPane.getItems().find((item) => item.getPath?.() === betaPath);
      assert.equal(editor.getText(), "Beta content\n");
      assert.equal(lumine.workspace.paneForItem(editor), openingPane);
      assert.deepEqual(otherPane.getItems(), []);
    } finally {
      await lumine.packages.deactivatePackage("launcher");
      otherPane.destroy();
    }
  });

  it("Ctrl-Alt-clicks only the external action for the clicked item", async () => {
    const result = await click(items[1], { ctrlKey: true, altKey: true });
    assert.equal(result.command, "fuzzy-files:open-external");
    assert.equal(result.status, "success");
    assert.deepEqual(
      external.openExternal.mock.calls.map((call) => call.arguments),
      [[betaPath]],
    );
    assert.equal(external.showInFolder.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("Alt-Shift-clicks only the reveal action for the clicked item", async () => {
    const result = await click(items[1], { altKey: true, shiftKey: true });
    assert.equal(result.command, "fuzzy-files:show-in-folder");
    assert.equal(result.status, "success");
    assert.deepEqual(
      external.showInFolder.mock.calls.map((call) => call.arguments),
      [[betaPath]],
    );
    assert.equal(external.openExternal.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("retains the picker and its native error after chooser failure", async (t) => {
    chooser(
      t,
      t.mock.fn(async () => {
        throw new Error("Chooser failed");
      }),
    );
    const result = await click(items[1], { altKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), { type: "error", message: "Chooser failed" });
    assert.equal(host.isVisible(), true);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
  });

  it("uses the next Launcher provider after the current edge withdraws", async (t) => {
    const earlier = chooser(t);
    const current = t.mock.fn(async () => {});
    const edge = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: current });
    leases.add(edge);
    edge.dispose();

    assert.equal((await click(items[1], { altKey: true })).status, "success");
    assert.deepEqual(
      earlier.mock.calls.map((call) => call.arguments),
      [
        [
          {
            path: betaPath,
            pane: host.window.getEditorContainer().getActivePane(),
          },
        ],
      ],
    );
    assert.equal(current.mock.callCount(), 0);
  });

  it("removes modifier listeners when a filtered row is retired", async (t) => {
    const choose = chooser(t);
    const retired = targetRow(items[1]);
    await model.setQuery("Alpha");
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      altKey: true,
    });
    retired.querySelector(".primary-line").dispatchEvent(event);
    await flushMicrotasks();
    assert.equal(event.defaultPrevented, false);
    assert.equal(choose.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(external.openExternal.mock.callCount(), 0);
  });

  it("resolves the standard opener and system-action keys locally", () => {
    const input = model.getQueryEditor().getElement();
    for (const [keystrokes, command] of [
      ["alt-enter", "fuzzy-files:choose-opener"],
      ["ctrl-alt-enter", "fuzzy-files:open-external"],
      ["alt-shift-enter", "fuzzy-files:show-in-folder"],
    ])
      assert.equal(
        lumine.keymaps.findKeyBindings({ target: input, keystrokes })[0]?.command,
        command,
      );
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async (t) => {
        const actions = t.mock.fn();
        const lease = model.onDidFinishAction(actions);
        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          shiftKey: true,
          ctrlKey,
        });
        targetRow(items[1]).querySelector(".primary-line").dispatchEvent(event);
        await flushMicrotasks();
        lease.dispose();
        assert.equal(model.getItemId(model.getSelectedItem()), model.getItemId(items[1]));
        assert.equal(event.defaultPrevented, true);
        assert.equal(actions.mock.callCount(), 0);
        assert.equal(host.isVisible(), true);
        assert.equal(lumine.application.openWindow.mock.callCount(), 0);
        assert.equal(open.mock.callCount(), 0);
        assert.equal(external.openExternal.mock.callCount(), 0);
        assert.equal(external.showInFolder.mock.callCount(), 0);
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    assert.equal(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "fuzzy-files:open-pending"),
      false,
    );
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("fuzzy-files:")),
        false,
      );
    }
  });

  for (const pending of [false, true])
    it("keeps default file opening governed by the preview setting " + pending, async () => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const result = await click(items[1], {});
      assert.equal(result.status, "success");
      assert.equal(result.command, "fuzzy-files:open");
      assert.equal(open.mock.callCount(), 1);
      assert.equal(open.mock.calls.at(-1).arguments[1].pending, pending);
      assert.equal(open.mock.calls.at(-1).arguments[1].opener, undefined);
      const editor = await open.mock.calls.at(-1).result;
      assert.equal(editor.getText(), "Beta content\n");
      assert.equal(lumine.workspace.paneForItem(editor).getPendingItem() === editor, pending);
    });
});
