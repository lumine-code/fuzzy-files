const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const { CompositeDisposable } = require("lumine");
const temp = require("@lumine-code/fs-temp").track();

describe("fuzzy-files recent files", () => {
  let dir, main, workspaceElement, leases;

  beforeEach(async () => {
    leases = new CompositeDisposable();
    dir = fs.realpathSync.native(temp.mkdirSync("fuzzy-files-recent-"));
    for (const name of ["alpha.txt", "beta.txt", "gamma.txt"]) {
      fs.writeFileSync(path.join(dir, name), `${name}\n`);
    }
    lumine.project.setPaths([dir]);
    lumine.config.set("fuzzy-files.recentCount", 10);
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);

    const activation = lumine.packages.startPackage("fuzzy-files");
    const opening = lumine.commands.dispatch(workspaceElement, "fuzzy-files:toggle");
    await activation;
    await opening;
    main = lumine.packages.getLoadedPackage("fuzzy-files").mainModule;
    await main.whenIndexed();
    await main.materialize();
    main.selectListHost.hide();
    await main.selectList.clearRecentItems();
  });

  afterEach(async () => {
    leases.dispose();
    await lumine.packages.deactivatePackage("fuzzy-files");
  });

  function provide(name, service) {
    leases.add(lumine.packages.serviceHub.provide(name, "1.0.0", service));
  }

  function itemNamed(name) {
    return main.items.find((item) => item.fPath === name);
  }

  async function showList() {
    await main.selectListHost.show();
    return main.selectList;
  }

  it("keeps the query and selected row without loading again when recent history changes", async (t) => {
    const list = await showList();
    list.setQuery("txt");
    await lumine.views.getNextUpdatePromise();
    const item = itemNamed("beta.txt");
    await list.selectItem(item);
    const reload = t.mock.method(list, "reload");
    const load = t.mock.method(main, "loadListSource");
    const loading = t.mock.method(list, "setLoadingState");

    await main.workspaceState.update("recentlyUsed", [itemNamed("alpha.txt").aPath]);
    await list.recordRecentItem(item);
    await lumine.views.getNextUpdatePromise();

    assert.equal(list.getQuery(), "txt");
    assert.equal(list.getItemId(list.getSelectedItem()), list.getItemId(item));
    assert.equal(reload.mock.callCount(), 0);
    assert.equal(load.mock.callCount(), 0);
    assert.equal(loading.mock.callCount(), 0);
  });

  function nextAction() {
    return new Promise((resolve) => {
      const disposable = main.selectList.onDidFinishAction((event) => {
        disposable.dispose();
        resolve(event);
      });
    });
  }

  it("remembers opened files and separates them from the ordinary results", async (t) => {
    const beta = itemNamed("beta.txt");
    const openResult = Promise.resolve();
    const open = t.mock.method(lumine.workspace, "open", () => openResult);
    const selectList = await showList();
    await selectList.selectItem(beta);

    await selectList.runAction("fuzzy-files:open");

    assert.ok(open.mock.callCount() > 0);
    assert.equal(open.mock.calls.at(-1).arguments[0], beta.aPath);
    assert.deepEqual(main.recentlyUsed, [beta.aPath]);
    assert.deepEqual(main.workspaceState.get("recentlyUsed", []), [beta.aPath]);

    await showList();
    assert.equal(selectList.getDisplayedItems()[0].aPath, beta.aPath);
    const separator = selectList.getElement().querySelector(".select-list-separator");
    assert.ok(separator.previousElementSibling.textContent.includes("beta.txt"));
    assert.ok(!separator.nextElementSibling.textContent.includes("beta.txt"));

    // Under a query the rows are ranked by score, so the recent section
    // stands down. The identifier does not change with it — the list decides
    // when the section applies, not the identity of the items in it.
    await selectList.setQuery("alpha");
    assert.equal(selectList.getItemId(beta), beta.aPath);
    assert.equal(selectList.getElement().querySelector(".select-list-separator"), null);

    selectList.getQueryEditor().setText("");
    await lumine.views.getNextUpdatePromise();
    await lumine.commands.dispatch(workspaceElement, "fuzzy-files:clear-recent");
    await lumine.views.getNextUpdatePromise();
    assert.deepEqual(main.recentlyUsed, []);
    assert.equal(selectList.getElement().querySelector(".select-list-separator"), null);
  });

  it("records the file for every action over it, not only an open", async (t) => {
    const gamma = itemNamed("gamma.txt");
    const openExternal = t.mock.fn();
    provide("open-external", {
      openExternal,
      showInFolder: t.mock.fn(),
    });
    const selectList = await showList();
    await selectList.selectItem(gamma);

    await selectList.runAction("fuzzy-files:open-external");

    assert.ok(
      openExternal.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [gamma.aPath])),
    );
    assert.deepEqual(main.recentlyUsed, [gamma.aPath]);
  });

  it("opens a Ctrl-Alt-clicked file externally without also opening it in the editor", async (t) => {
    const alpha = itemNamed("alpha.txt");
    const gamma = itemNamed("gamma.txt");
    const openResult2 = Promise.resolve();
    const open = t.mock.method(lumine.workspace, "open", () => openResult2);
    const openExternal = t.mock.fn();
    provide("open-external", { openExternal });
    const selectList = await showList();
    await selectList.selectItem(alpha);
    const index = selectList.getDisplayedItems().findIndex((item) => item.aPath === gamma.aPath);
    const row = selectList.getElement().querySelectorAll("li[role='option']")[index];

    const action = nextAction();
    row.dispatchEvent(
      new MouseEvent("click", {
        altKey: true,
        ctrlKey: true,
        button: 0,
        bubbles: true,
        cancelable: true,
      }),
    );
    await action;

    assert.ok(
      openExternal.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [gamma.aPath])),
    );
    assert.equal(open.mock.callCount(), 0);
    assert.deepEqual(main.recentlyUsed, [gamma.aPath]);
  });

  it("opens the chooser for the Alt-clicked file even without an external service", async (t) => {
    const gamma = itemNamed("gamma.txt");
    const openResult3 = Promise.resolve();
    const open = t.mock.method(lumine.workspace, "open", () => openResult3);
    const choose = t.mock.fn(async () => {});
    provide("launcher", { open: choose });
    const selectList = await showList();
    const index = selectList.getDisplayedItems().findIndex((item) => item.aPath === gamma.aPath);
    const row = selectList.getElement().querySelectorAll("li[role='option']")[index];

    const action = nextAction();
    row.dispatchEvent(
      new MouseEvent("click", { altKey: true, button: 0, bubbles: true, cancelable: true }),
    );
    const result = await action;

    assert.equal(result.command, "fuzzy-files:choose-opener");
    assert.equal(choose.mock.callCount(), 1);
    assert.equal(choose.mock.calls.at(-1).arguments[0].path, gamma.aPath);
    assert.equal(open.mock.callCount(), 0);
    assert.deepEqual(main.recentlyUsed, []);
  });

  it("records a file it trashed, since the trash is where it is put back from", async (t) => {
    const gamma = itemNamed("gamma.txt");
    const trashItemResult = Promise.resolve();
    t.mock.method(lumine.shell, "trashItem", () => trashItemResult);
    const selectList = await showList();
    await selectList.selectItem(gamma);

    await selectList.runAction("fuzzy-files:trash");

    assert.ok(
      lumine.shell.trashItem.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [gamma.aPath]),
      ),
    );
    assert.deepEqual(main.recentlyUsed, [gamma.aPath]);
  });

  it("drops one file from the section without closing the list", async () => {
    const beta = itemNamed("beta.txt");
    await main.selectList.recordRecentItem(itemNamed("gamma.txt"));
    await main.selectList.recordRecentItem(beta);
    const selectList = await showList();
    await selectList.selectItem(beta);

    await selectList.runAction("select-list:remove-recent");

    assert.deepEqual(main.recentlyUsed, [itemNamed("gamma.txt").aPath]);
    assert.equal(main.selectListHost.isVisible(), true);
    assert.equal(selectList.getSelectedItem().aPath, beta.aPath);
  });

  it("offers the action only while a recent file is selected", async () => {
    const beta = itemNamed("beta.txt");
    await main.selectList.recordRecentItem(beta);
    const selectList = await showList();

    await selectList.selectItem(beta);
    let actions = selectList.getAvailableActions().map((action) => action.command);
    assert.ok(actions.includes("select-list:remove-recent"));

    await selectList.selectItem(itemNamed("alpha.txt"));
    actions = selectList.getAvailableActions().map((action) => action.command);
    assert.ok(!actions.includes("select-list:remove-recent"));
    assert.ok(actions.includes("fuzzy-files:open-external"));
  });

  it("caps recent files at the configured count", async () => {
    lumine.config.set("fuzzy-files.recentCount", 2);
    await main.selectList.recordRecentItem(itemNamed("alpha.txt"));
    await main.selectList.recordRecentItem(itemNamed("beta.txt"));
    await main.selectList.recordRecentItem(itemNamed("gamma.txt"));

    assert.deepEqual(main.recentlyUsed, [
      itemNamed("gamma.txt").aPath,
      itemNamed("beta.txt").aPath,
    ]);
  });

  it("loads persisted project recents after package reactivation", async () => {
    const betaPath = itemNamed("beta.txt").aPath;
    await main.selectList.recordRecentItem(itemNamed("beta.txt"));
    await lumine.packages.deactivatePackage("fuzzy-files");
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;

    assert.deepEqual(main.recentlyUsed, [betaPath]);
  });
  it("projects stored history changes into the existing list and persists the next use", async () => {
    const list = main.selectList;
    const restored = itemNamed("beta.txt").aPath;
    await main.workspaceState.update("recentlyUsed", [restored]);
    assert.equal(main.selectList, list);
    assert.deepEqual(list.getRecentItemIds(), [restored]);
    await list.recordRecentItem(itemNamed("alpha.txt"));
    assert.deepEqual(main.workspaceState.get("recentlyUsed", []), [
      list.getItemId(itemNamed("alpha.txt")),
      restored,
    ]);
  });
  it("keeps concurrent records from two window lists and honours removal and clear", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    try {
      const local = main.selectList;
      const remote = main.ensureFinder(extra).getModel();
      const first = itemNamed("alpha.txt");
      const second = itemNamed("beta.txt");
      const ids = [local.getItemId(second), local.getItemId(first)];
      await Promise.all([local.recordRecentItem(first), remote.recordRecentItem(second)]);
      assert.deepEqual(main.workspaceState.get("recentlyUsed"), ids);
      assert.deepEqual(local.getRecentItemIds(), ids);
      assert.deepEqual(remote.getRecentItemIds(), ids);
      await local.removeRecentItem(ids[1]);
      assert.deepEqual(main.workspaceState.get("recentlyUsed"), [ids[0]]);
      await remote.clearRecentItems();
      assert.deepEqual(main.workspaceState.get("recentlyUsed"), []);
    } finally {
      await lumine.workspace.closeEditorWindow(extra);
    }
  });
});
