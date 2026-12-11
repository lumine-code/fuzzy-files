const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("fuzzy-files standard opening gestures", () => {
  let owner, host, model, items, scratch, alphaPath, betaPath, leases, external, open;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    spyOn(owner, "loadListSource").and.resolveTo({ items });
    host = owner.ensureFinder();
    external = {
      openExternal: jasmine.createSpy("openExternal").and.resolveTo(""),
      showInFolder: jasmine.createSpy("showInFolder").and.resolveTo(""),
    };
    leases.add(lumine.packages.serviceHub.provide("open-external", "1.0.0", external));
    spyOn(lumine.application, "openWindow").and.resolveTo();
    open = spyOn(lumine.workspace, "open").and.callThrough();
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

  function chooser(listener = jasmine.createSpy("choose").and.resolveTo()) {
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
      expect(host.isVisible()).toBe(true);
      expect(model.getQuery()).toBe("txt");
      expect(pane.getActiveItem().getPath()).toBe(item.aPath);
      expect(open.calls.mostRecent().args[1].pane).toBe(pane);
    }
    host.cancel();
    expect(owner.finders.get(host.window).opening).toBeNull();
  });

  it("Alt-clicks the clicked row into Launcher without invoking the ordinary action", async () => {
    const choose = chooser();
    const pane = host.window.getEditorContainer().getActivePane();
    const result = await click(items[1], { altKey: true });
    expect(result.status).toBe("success");
    expect(result.command).toBe("fuzzy-files:choose-opener");
    expect(choose).toHaveBeenCalledOnceWith({ path: betaPath, pane });
    expect(open).not.toHaveBeenCalled();
    expect(lumine.application.openWindow).not.toHaveBeenCalled();
    expect(external.openExternal).not.toHaveBeenCalled();
  });

  it("opens the selected item chooser through Alt-Enter", async () => {
    const choose = chooser();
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
    expect(result.command).toBe("fuzzy-files:choose-opener");
    expect(choose).toHaveBeenCalledTimes(1);
    expect(choose.calls.mostRecent().args[0].path).toBe(betaPath);
    expect(open).not.toHaveBeenCalled();
    expect(lumine.application.openWindow).not.toHaveBeenCalled();
  });

  it("keeps the finder's opening pane when another pane becomes active before Alt-click", async () => {
    const nativeChooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    const openingPane = host.window.getEditorContainer().getActivePane();
    const otherPane = openingPane.splitRight();
    otherPane.activate();
    expect(host.window.getEditorContainer().getActivePane()).toBe(otherPane);
    try {
      const result = await click(items[1], { altKey: true });
      expect(result.status).toBe("success");
      const child = nativeChooser.pickers.get(host.window);
      expect(child.context.path).toBe(betaPath);
      expect(child.context.pane).toBe(openingPane);
      await child.host.getModel().selectItemById("text-editor");
      expect((await child.host.getModel().confirmSelection()).status).toBe("success");
      const editor = openingPane.getItems().find((item) => item.getPath?.() === betaPath);
      expect(editor.getText()).toBe("Beta content\n");
      expect(lumine.workspace.paneForItem(editor)).toBe(openingPane);
      expect(otherPane.getItems()).toEqual([]);
    } finally {
      await lumine.packages.deactivatePackage("launcher");
      otherPane.destroy();
    }
  });

  it("Ctrl-Alt-clicks only the external action for the clicked item", async () => {
    const result = await click(items[1], { ctrlKey: true, altKey: true });
    expect(result.command).toBe("fuzzy-files:open-external");
    expect(result.status).toBe("success");
    expect(external.openExternal.calls.allArgs()).toEqual([[betaPath]]);
    expect(external.showInFolder).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(lumine.application.openWindow).not.toHaveBeenCalled();
  });

  it("Alt-Shift-clicks only the reveal action for the clicked item", async () => {
    const result = await click(items[1], { altKey: true, shiftKey: true });
    expect(result.command).toBe("fuzzy-files:show-in-folder");
    expect(result.status).toBe("success");
    expect(external.showInFolder.calls.allArgs()).toEqual([[betaPath]]);
    expect(external.openExternal).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(lumine.application.openWindow).not.toHaveBeenCalled();
  });

  it("retains the picker and its native error after chooser failure", async () => {
    chooser(jasmine.createSpy("failed chooser").and.rejectWith(new Error("Chooser failed")));
    const result = await click(items[1], { altKey: true });
    expect(result.status).toBe("error");
    expect(model.getStatus()).toEqual({ type: "error", message: "Chooser failed" });
    expect(host.isVisible()).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(lumine.application.openWindow).not.toHaveBeenCalled();
  });

  it("uses the next Launcher provider after the current edge withdraws", async () => {
    const earlier = chooser();
    const current = jasmine.createSpy("current chooser").and.resolveTo();
    const edge = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: current });
    leases.add(edge);
    edge.dispose();

    expect((await click(items[1], { altKey: true })).status).toBe("success");
    expect(earlier).toHaveBeenCalledOnceWith({
      path: betaPath,
      pane: host.window.getEditorContainer().getActivePane(),
    });
    expect(current).not.toHaveBeenCalled();
  });

  it("removes modifier listeners when a filtered row is retired", async () => {
    const choose = chooser();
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
    expect(event.defaultPrevented).toBe(false);
    expect(choose).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(external.openExternal).not.toHaveBeenCalled();
  });

  it("resolves the standard opener and system-action keys locally", () => {
    const input = model.getQueryEditor().getElement();
    for (const [keystrokes, command] of [
      ["alt-enter", "fuzzy-files:choose-opener"],
      ["ctrl-alt-enter", "fuzzy-files:open-external"],
      ["alt-shift-enter", "fuzzy-files:show-in-folder"],
    ])
      expect(lumine.keymaps.findKeyBindings({ target: input, keystrokes })[0]?.command).toBe(
        command,
      );
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async () => {
        const actions = jasmine.createSpy("finished action");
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
        expect(model.getItemId(model.getSelectedItem())).toBe(model.getItemId(items[1]));
        expect(event.defaultPrevented).toBe(true);
        expect(actions).not.toHaveBeenCalled();
        expect(host.isVisible()).toBe(true);
        expect(lumine.application.openWindow).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(external.openExternal).not.toHaveBeenCalled();
        expect(external.showInFolder).not.toHaveBeenCalled();
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    expect(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "fuzzy-files:open-pending"),
    ).toBe(false);
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      expect(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("fuzzy-files:")),
      ).toBe(false);
    }
  });

  for (const pending of [false, true])
    it("keeps default file opening governed by the preview setting " + pending, async () => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const result = await click(items[1], {});
      expect(result.status).toBe("success");
      expect(result.command).toBe("fuzzy-files:open");
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.calls.mostRecent().args[1].pending).toBe(pending);
      expect(open.calls.mostRecent().args[1].opener).toBeUndefined();
      const editor = await open.calls.mostRecent().returnValue;
      expect(editor.getText()).toBe("Beta content\n");
      expect(lumine.workspace.paneForItem(editor).getPendingItem() === editor).toBe(pending);
    });
});
