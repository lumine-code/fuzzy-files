const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { CompositeDisposable } = require("lumine");

describe("fuzzy-files item actions", () => {
  let main;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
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

  it("keeps rebuilding local and available without a selected file", async (t) => {
    main.selectList.selectNone();
    const refresh = main.selectList
      .getAvailableActions()
      .find(({ command }) => command === "fuzzy-files:refresh-index");

    assert.equal(refresh.context, "dialog");
    assert.deepEqual(refresh.keystrokes, ["f5"]);
    const commands = lumine.commands
      .findCommands({ target: lumine.views.getView(lumine.workspace) })
      .map(({ name }) => name);
    assert.ok(!commands.includes("fuzzy-files:refresh"));
    assert.ok(!commands.includes("fuzzy-files:refresh-index"));

    const rebuild = t.mock.method(main, "refresh", () => {});
    await main.selectList.runAction("fuzzy-files:refresh-index");
    assert.equal(rebuild.mock.callCount(), 1);
  });

  it("describes its explicit actions with command metadata and keybindings", async () => {
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions.test.js",
          distance: 1,
        },
      ],
    });
    const actions = main.selectList.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));
    const chooseOpener = byCommand.get("fuzzy-files:choose-opener");
    assert.equal(chooseOpener.description, "Choose how and where to open the selected file.");
    assert.deepEqual(chooseOpener.keystrokes, ["alt-enter"]);
    assert.equal(chooseOpener.disposition, "push");

    const openExternal = byCommand.get("fuzzy-files:open-external");
    assert.equal(openExternal.name, "Open External");
    assert.equal(openExternal.description, "Open the file in the default external program.");
    assert.deepEqual(openExternal.keystrokes, ["ctrl-alt-enter"]);

    const insertRelative = byCommand.get("fuzzy-files:insert-relative-path");
    // `alt-v` is a chord prefix and nothing else. Binding it as a complete
    // keystroke too made every press sit out the 1000 ms partial-match timeout
    // before the default variant fired.
    assert.deepEqual([...insertRelative.keystrokes].sort(), ["alt-v alt-r"]);

    // Every action explains itself with more than a restated title.
    for (const action of actions) {
      assert.ok(action.description);
    }
    assert.equal(
      byCommand.get("fuzzy-files:copy-absolute-path").description,
      "Copy the full path from the filesystem root to the clipboard.",
    );
    assert.deepEqual(byCommand.get("fuzzy-files:open").keystrokes, ["enter"]);
    assert.equal(byCommand.get("fuzzy-files:trash").tone, "danger");

    // Chrome and global commands stay out.
    assert.equal(byCommand.has("core:confirm"), false);
    assert.equal(byCommand.has("select-list:actions"), false);
    assert.equal(byCommand.has("fuzzy-files:toggle"), false);
  });

  it("offers the core recent actions only while recent files exist", async () => {
    main.selectList.selectNone();
    const hasClear = () =>
      main.selectList
        .getAvailableActions()
        .some(({ command }) => command === "select-list:clear-recents");

    assert.equal(hasClear(), false);
    await main.selectList.setRecentItemIds([__filename]);
    assert.equal(hasClear(), true);
    assert.equal(
      main.selectList
        .getAvailableActions()
        .find(({ command }) => command === "select-list:clear-recents").context,
      "dialog",
    );
  });

  it("separates the actions about the list from the actions about the file", async () => {
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions.test.js",
          distance: 1,
        },
      ],
    });
    const rows = main.selectList.getAvailableActions();
    const contextOf = (command) => rows.find((row) => row.command === command)?.context;

    assert.equal(contextOf("fuzzy-files:open-external"), "item");
    assert.equal(contextOf("fuzzy-files:refresh-index"), "dialog");
    assert.equal(contextOf("fuzzy-files:use-forward-slashes"), "dialog");
    assert.equal(rows.find((row) => row.command === "fuzzy-files:open-external").group, "Open");
    assert.equal(rows.find((row) => row.command === "fuzzy-files:refresh-index").group, "Finder");
  });

  it("shows the shared action palette as a flow step and runs against the master list", async (t) => {
    await main.selectListHost.show();

    assert.equal(await main.selectListHost.showActions(), true);

    assert.deepEqual(lumine.workspace.getModalTrail(), ["Files", "Actions"]);
    lumine.workspace.popModal();

    const spy = t.mock.method(main, "refresh", () => {});
    await main.selectList.runAction("fuzzy-files:refresh-index");

    assert.ok(spy.mock.callCount() > 0);
    assert.ok(main.selectListHost.isVisible());
  });

  it("trashes the selected item through the shell service", async (t) => {
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions.test.js",
          distance: 1,
        },
      ],
    });
    const trashItemResult = Promise.resolve();
    t.mock.method(lumine.shell, "trashItem", () => trashItemResult);
    t.mock.method(lumine.notifications, "addSuccess", () => {});

    await main.selectList.runAction("fuzzy-files:trash");

    globalThis.assertCalledWith(lumine.shell.trashItem, __filename);
    assert.ok(lumine.notifications.addSuccess.mock.callCount() > 0);
  });

  describe("file clipboard actions", () => {
    let leases;
    const item = {
      id: __filename,
      aPath: __filename,
      pPath: __dirname,
      fPath: "item-actions.test.js",
      distance: 1,
    };

    beforeEach(() => {
      leases = new CompositeDisposable();
    });

    afterEach(() => {
      leases.dispose();
    });

    function publishClipboard(t) {
      const service = {
        copyPaths: t.mock.fn(async () => true),
        cutPaths: t.mock.fn(async () => true),
      };
      const lease = lumine.packages.serviceHub.provide("native-clip", "1.0.0", service);
      leases.add(lease);
      return { service, lease };
    }

    it("warns when no clipboard provider is connected", async (t) => {
      const request = t.mock.method(lumine.packages, "requestService", () => {});
      const warn = t.mock.method(lumine.notifications, "addWarning", () => {});

      assert.equal(await main.performAction("clip", { effect: "cut" }, { item }), false);

      assert.equal(request.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(warn), [
        [
          "System clipboard service not available",
          {
            detail: "The native-clip package is required for Cut/Copy file operations",
          },
        ],
      ]);
    });

    it("copies the selected file through the active provider after an earlier provider withdraws", async (t) => {
      const earlier = publishClipboard(t);
      const active = publishClipboard(t);
      earlier.lease.dispose();
      await main.selectList.update({ items: [item] });
      await main.selectList.selectItem(item);

      await main.selectList.runAction("fuzzy-files:copy-file");

      assert.deepEqual(globalThis.callArgs(active.service.copyPaths), [[[__filename]]]);
      assert.equal(earlier.service.copyPaths.mock.callCount(), 0);
    });

    it("uses the latest clipboard provider and falls back when it withdraws", async (t) => {
      const earlier = publishClipboard(t);
      const active = publishClipboard(t);

      assert.equal(await main.performAction("clip", { effect: "cut" }, { item }), true);
      assert.deepEqual(globalThis.callArgs(active.service.cutPaths), [[[__filename]]]);
      assert.equal(earlier.service.cutPaths.mock.callCount(), 0);

      active.lease.dispose();

      assert.equal(await main.performAction("clip", { effect: "cut" }, { item }), true);
      assert.deepEqual(globalThis.callArgs(earlier.service.cutPaths), [[[__filename]]]);
      assert.equal(active.service.cutPaths.mock.callCount(), 1);
    });

    it("propagates the active clipboard provider's error", async (t) => {
      const { service } = publishClipboard(t);
      const error = new Error("Clipboard failed");
      const mockFailure = error;
      service.copyPaths.mock.mockImplementation(() => Promise.reject(mockFailure));

      await assert.rejects(
        main.performAction("clip", { effect: "copy" }, { item }),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(error),
      );
    });
  });

  it("opens with the parsed line captured when the action starts", async (t) => {
    const item = {
      id: __filename,
      aPath: __filename,
      pPath: __dirname,
      fPath: "item-actions.test.js",
      distance: 1,
    };
    await main.selectList.update({ items: [item], query: "item-actions:7" });
    const open = t.mock.method(lumine.workspace, "open", async () => {});

    await main.selectList.runAction("fuzzy-files:open");

    assert.ok(open.mock.callCount() > 0);
    assert.equal(open.mock.calls.at(-1).arguments[0], __filename);
    assert.equal(open.mock.calls.at(-1).arguments[1].initialLine, 6);
  });

  it("parses a trailing line after a literal colon without truncating the path", () => {
    assert.deepEqual(main.parseQuery("source:id/file.js:7"), {
      text: "source:id/file.js",
      data: { initialLine: 6 },
    });
    assert.deepEqual(main.parseQuery("source:id/file.js"), { text: "source:id/file.js", data: {} });
    assert.deepEqual(main.parseQuery("source:id/file.js:"), {
      text: "source:id/file.js",
      data: {},
    });
  });

  for (const mode of ["open", "split"]) {
    it("does not " + mode + " after the picker is cancelled during a path check", async (t) => {
      const fs = require("node:fs");
      const pending = Promise.withResolvers();
      const stat = t.mock.method(fs.promises, "stat", () => pending.promise);
      const opened = t.mock.method(lumine.workspace, "open", async () => {});
      const controller = new AbortController();
      const request = main.performAction(
        mode,
        { side: "right" },
        {
          item: { aPath: __filename },
          signal: controller.signal,
        },
      );
      controller.abort();
      pending.resolve({ isFile: () => true });
      await request;
      assert.equal(stat.mock.callCount(), 1);
      assert.equal(opened.mock.callCount(), 0);
    });
  }

  it("uses the displayed project path and only the trailing line when pasting absolute paths", (t) => {
    const path = require("node:path");
    const relative = path.join("7", "file7.js");
    const absolute = path.join(__dirname, relative);
    const index = main.ensureFileIndex();
    const saved = index.roots;
    t.after(() => (index.roots = saved));
    index.roots = [
      { path: path.dirname(__dirname), paths: [path.dirname(__dirname)] },
      { path: __dirname, paths: [__dirname] },
    ];
    const probe = t.mock.method(lumine.project, "relativizePath");
    for (const roots of [1, 2]) {
      main.projectCount = roots;
      const text = roots === 1 ? relative : path.join(path.basename(__dirname), relative);
      assert.deepEqual(main.parseQuery(absolute + ":7"), { text, data: { initialLine: 6 } });
      assert.deepEqual(main.parseQuery(absolute), { text, data: {} });
    }
    assert.equal(probe.mock.callCount(), 0);
  });

  it("preserves the cursor when reopening a file without a line suffix", async (t) => {
    const editor = await lumine.workspace.open(__filename);
    editor.setCursorBufferPosition([6, 3]);
    await main.selectList.update({
      items: [
        {
          id: __filename,
          aPath: __filename,
          pPath: __dirname,
          fPath: "item-actions.test.js",
          distance: 1,
        },
      ],
      query: "item-actions",
    });
    const open = t.mock.method(lumine.workspace, "open");

    await main.selectList.runAction("fuzzy-files:open");

    assert.equal(open.mock.calls.at(-1).arguments[1].initialLine, undefined);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [6, 3]);
  });
});
