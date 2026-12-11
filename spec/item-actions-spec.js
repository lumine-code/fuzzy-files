const { CompositeDisposable } = require("lumine");

describe("fuzzy-files item actions", () => {
  let main;

  beforeEach(async () => {
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    // The package activates on its commands, so dispatch one to trigger it;
    // activation also loads the package keymap the actions list reads.
    await lumine.packages.startPackage("fuzzy-files");
    await lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "fuzzy-files:toggle");
    main = lumine.packages.getLoadedPackage("fuzzy-files").mainModule;
    main.selectListHost.hide();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
  });

  it("keeps rebuilding local and available without a selected file", async () => {
    main.selectList.selectNone();
    const refresh = main.selectList
      .getAvailableActions()
      .find(({ command }) => command === "fuzzy-files:refresh-index");

    expect(refresh.context).toBe("dialog");
    expect(refresh.keystrokes).toEqual(["f5"]);
    const commands = lumine.commands
      .findCommands({ target: lumine.views.getView(lumine.workspace) })
      .map(({ name }) => name);
    expect(commands).not.toContain("fuzzy-files:refresh");
    expect(commands).not.toContain("fuzzy-files:refresh-index");

    const rebuild = spyOn(main, "refresh");
    await main.selectList.runAction("fuzzy-files:refresh-index");
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it("describes its explicit actions with command metadata and keybindings", async () => {
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions-spec.js",
          distance: 1,
        },
      ],
    });
    const actions = main.selectList.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));
    const chooseOpener = byCommand.get("fuzzy-files:choose-opener");
    expect(chooseOpener.description).toBe("Choose how and where to open the selected file.");
    expect(chooseOpener.keystrokes).toEqual(["alt-enter"]);
    expect(chooseOpener.disposition).toBe("push");

    const openExternal = byCommand.get("fuzzy-files:open-external");
    expect(openExternal.name).toBe("Open External");
    expect(openExternal.description).toBe("Open the file in the default external program.");
    expect(openExternal.keystrokes).toEqual(["ctrl-alt-enter"]);

    const insertRelative = byCommand.get("fuzzy-files:insert-relative-path");
    // `alt-v` is a chord prefix and nothing else. Binding it as a complete
    // keystroke too made every press sit out the 1000 ms partial-match timeout
    // before the default variant fired.
    expect([...insertRelative.keystrokes].sort()).toEqual(["alt-v alt-r"]);

    // Every action explains itself with more than a restated title.
    for (const action of actions) {
      expect(action.description).toBeTruthy();
    }
    expect(byCommand.get("fuzzy-files:copy-absolute-path").description).toBe(
      "Copy the full path from the filesystem root to the clipboard.",
    );
    expect(byCommand.get("fuzzy-files:open").keystrokes).toEqual(["enter"]);
    expect(byCommand.get("fuzzy-files:trash").tone).toBe("danger");

    // Chrome and global commands stay out.
    expect(byCommand.has("core:confirm")).toBe(false);
    expect(byCommand.has("select-list:actions")).toBe(false);
    expect(byCommand.has("fuzzy-files:toggle")).toBe(false);
  });

  it("offers the core recent actions only while recent files exist", async () => {
    main.selectList.selectNone();
    const hasClear = () =>
      main.selectList
        .getAvailableActions()
        .some(({ command }) => command === "select-list:clear-recents");

    expect(hasClear()).toBe(false);
    await main.selectList.setRecentItemIds([__filename]);
    expect(hasClear()).toBe(true);
    expect(
      main.selectList
        .getAvailableActions()
        .find(({ command }) => command === "select-list:clear-recents").context,
    ).toBe("dialog");
  });

  it("separates the actions about the list from the actions about the file", async () => {
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions-spec.js",
          distance: 1,
        },
      ],
    });
    const rows = main.selectList.getAvailableActions();
    const contextOf = (command) => rows.find((row) => row.command === command)?.context;

    expect(contextOf("fuzzy-files:open-external")).toBe("item");
    expect(contextOf("fuzzy-files:refresh-index")).toBe("dialog");
    expect(contextOf("fuzzy-files:use-forward-slashes")).toBe("dialog");
    expect(rows.find((row) => row.command === "fuzzy-files:open-external").group).toBe("Open");
    expect(rows.find((row) => row.command === "fuzzy-files:refresh-index").group).toBe("Finder");
  });

  it("shows the shared action palette as a flow step and runs against the master list", async () => {
    await main.selectListHost.show();

    expect(await main.selectListHost.showActions()).toBe(true);

    expect(lumine.workspace.getModalTrail()).toEqual(["Files", "Actions"]);
    lumine.workspace.popModal();

    const spy = spyOn(main, "refresh");
    await main.selectList.runAction("fuzzy-files:refresh-index");

    expect(spy).toHaveBeenCalled();
    expect(main.selectListHost.isVisible()).toBeTruthy();
  });

  it("trashes the selected item through the shell service", async () => {
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions-spec.js",
          distance: 1,
        },
      ],
    });
    spyOn(lumine.shell, "trashItem").and.returnValue(Promise.resolve());
    spyOn(lumine.notifications, "addSuccess");

    await main.selectList.runAction("fuzzy-files:trash");

    expect(lumine.shell.trashItem).toHaveBeenCalledWith(__filename);
    expect(lumine.notifications.addSuccess).toHaveBeenCalled();
  });

  describe("file clipboard actions", () => {
    let leases;
    const item = {
      id: __filename,
      aPath: __filename,
      pPath: __dirname,
      fPath: "item-actions-spec.js",
      distance: 1,
    };

    beforeEach(() => {
      leases = new CompositeDisposable();
    });

    afterEach(() => {
      leases.dispose();
    });

    function publishClipboard() {
      const service = {
        copyPaths: jasmine.createSpy("copyPaths").and.resolveTo(true),
        cutPaths: jasmine.createSpy("cutPaths").and.resolveTo(true),
      };
      const lease = lumine.packages.serviceHub.provide("native-clip", "1.0.0", service);
      leases.add(lease);
      return { service, lease };
    }

    it("warns when no clipboard provider is connected", async () => {
      const request = spyOn(lumine.packages, "requestService");
      const warn = spyOn(lumine.notifications, "addWarning");

      expect(await main.performAction("clip", { effect: "cut" }, { item })).toBe(false);

      expect(request).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnceWith("System clipboard service not available", {
        detail: "The native-clip package is required for Cut/Copy file operations",
      });
    });

    it("copies the selected file through the active provider after an earlier provider withdraws", async () => {
      const earlier = publishClipboard();
      const active = publishClipboard();
      earlier.lease.dispose();
      await main.selectList.update({ items: [item] });
      await main.selectList.selectItem(item);

      await main.selectList.runAction("fuzzy-files:copy-file");

      expect(active.service.copyPaths).toHaveBeenCalledOnceWith([__filename]);
      expect(earlier.service.copyPaths).not.toHaveBeenCalled();
    });

    it("uses the latest clipboard provider and falls back when it withdraws", async () => {
      const earlier = publishClipboard();
      const active = publishClipboard();

      expect(await main.performAction("clip", { effect: "cut" }, { item })).toBe(true);
      expect(active.service.cutPaths).toHaveBeenCalledOnceWith([__filename]);
      expect(earlier.service.cutPaths).not.toHaveBeenCalled();

      active.lease.dispose();

      expect(await main.performAction("clip", { effect: "cut" }, { item })).toBe(true);
      expect(earlier.service.cutPaths).toHaveBeenCalledOnceWith([__filename]);
      expect(active.service.cutPaths).toHaveBeenCalledTimes(1);
    });

    it("propagates the active clipboard provider's error", async () => {
      const { service } = publishClipboard();
      const error = new Error("Clipboard failed");
      service.copyPaths.and.rejectWith(error);

      await expectAsync(main.performAction("clip", { effect: "copy" }, { item })).toBeRejectedWith(
        error,
      );
    });
  });

  it("opens with the parsed line captured when the action starts", async () => {
    const item = {
      id: __filename,
      aPath: __filename,
      pPath: __dirname,
      fPath: "item-actions-spec.js",
      distance: 1,
    };
    await main.selectList.update({ items: [item], query: "item-actions:7" });
    const open = spyOn(lumine.workspace, "open").and.resolveTo();

    await main.selectList.runAction("fuzzy-files:open");

    expect(open).toHaveBeenCalled();
    expect(open.calls.mostRecent().args[0]).toBe(__filename);
    expect(open.calls.mostRecent().args[1].initialLine).toBe(6);
  });

  it("preserves the cursor when reopening a file without a line suffix", async () => {
    const editor = await lumine.workspace.open(__filename);
    editor.setCursorBufferPosition([6, 3]);
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions-spec.js",
          distance: 1,
        },
      ],
      query: "item-actions",
    });
    const open = spyOn(lumine.workspace, "open").and.callThrough();

    await main.selectList.runAction("fuzzy-files:open");

    expect(open.calls.mostRecent().args[1].initialLine).toBeUndefined();
    expect(editor.getCursorBufferPosition().toArray()).toEqual([6, 3]);
  });
});
