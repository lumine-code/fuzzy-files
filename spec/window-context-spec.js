const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("window-local file finders", () => {
  let directory;
  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finder-window-")));
    fs.writeFileSync(path.join(directory, "first.txt"), "first");
    fs.writeFileSync(path.join(directory, "second.txt"), "second");
    lumine.project.setPaths([directory]);
    await lumine.packages.activatePackage("fuzzy-files");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
    await lumine.workspace.discardEditorWindows();
    for (const item of [...lumine.workspace.getPaneItems()])
      await lumine.workspace.paneForItem(item).destroyItem(item, true);
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    for (const file of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, file));
    fs.rmdirSync(directory);
  });

  it("pages one path snapshot for two finders in the same directory", async () => {
    const workspace = lumine.workspace;
    const mainWindow = workspace.getMainWindow();
    const first = await workspace.open(path.join(directory, "first.txt"));
    const extra = await workspace.openEditorWindow({ show: false });
    const second = await workspace.open(path.join(directory, "second.txt"), {
      pane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.commands.dispatch(first.getElement(), "fuzzy-files:toggle");
    await lumine.commands.dispatch(second.getElement(), "fuzzy-files:toggle");
    const main = lumine.packages.getActivePackage("fuzzy-files").mainModule;
    await main.whenPrepared();
    const local = main.finders.get(mainWindow);
    const remote = main.finders.get(extra);
    await local.model.setQuery("second");
    await remote.model.setQuery("first");

    const request = spyOn(main.fileIndex, "request").and.callThrough();
    const paths = Array.from({ length: 8194 }, (_, index) =>
      path.join(directory, "nested", `data-${index}.txt`),
    );
    await main.queueIndexChanges(paths, []);

    expect(request.calls.allArgs().filter(([type]) => type === "page").length).toBe(2);
    expect(local.snapshot.items === remote.snapshot.items).toBe(true);
    expect(local.model.workerPreparation.client).toBe(remote.model.workerPreparation.client);
    expect(local.model.model._records).toBe(remote.model.model._records);
    expect(local.model.workerPreparation.rankings === remote.model.workerPreparation.rankings).toBe(
      false,
    );
    expect(local.snapshot.items.map(({ aPath }) => aPath)).toEqual(
      [first.getPath(), second.getPath(), ...paths].sort(),
    );
    expect(local.snapshot.items.find(({ aPath }) => aPath === first.getPath()).distance).toBe(1);
    expect(local.snapshot.items.find(({ aPath }) => aPath === paths[0]).distance).toBe(2);
    expect(local.model.getQuery()).toBe("second");
    expect(remote.model.getQuery()).toBe("first");
  });

  it("keeps independent queries and opens splits in the invoking window", async () => {
    const workspace = lumine.workspace;
    const mainWindow = workspace.getMainWindow();
    const first = await workspace.open(path.join(directory, "first.txt"));
    const extra = await workspace.openEditorWindow({ show: false });
    const second = await workspace.open(path.join(directory, "second.txt"), {
      pane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.commands.dispatch(first.getElement(), "fuzzy-files:toggle");
    await lumine.commands.dispatch(second.getElement(), "fuzzy-files:toggle");
    const main = lumine.packages.getActivePackage("fuzzy-files").mainModule;
    const local = main.finders.get(mainWindow),
      remote = main.finders.get(extra);
    expect(local.host.isVisible()).toBe(true);
    expect(remote.host.isVisible()).toBe(true);
    expect(remote.model.getElement().ownerDocument).toBe(extra.getDocument());
    await local.model.setQuery("second");
    await remote.model.setQuery("first");
    expect(local.model.getQuery()).toBe("second");
    expect(remote.model.getQuery()).toBe("first");
    const remoteWorker = remote.model.workerPreparation;
    const syncList = spyOn(main, "syncList").and.callThrough();
    await local.model.selectItem(
      local.model.getItems().find((item) => item.aPath === second.getPath()),
    );
    await local.model.runAction("fuzzy-files:split-right");
    expect(mainWindow.getEditorContainer().getPanes().length).toBe(2);
    expect(extra.getEditorContainer().getPanes().length).toBe(1);
    expect(syncList).not.toHaveBeenCalled();
    expect(remote.model.isFiltering()).toBe(false);
    expect(remote.model.workerPreparation).toBe(remoteWorker);
    await remote.model.selectItem(
      remote.model.getItems().find((item) => item.aPath === first.getPath()),
    );
    await remote.model.runAction("fuzzy-files:open");
    expect(extra.getEditorContainer().getActiveEmbeddedTextEditor().getPath()).toBe(
      first.getPath(),
    );
    expect(local.model.getRecentItemIds()).toEqual(remote.model.getRecentItemIds());

    await local.host.show({ query: "second" });
    await remote.host.show({ query: "first" });
    const unchangedRemote = remote.model.workerPreparation;
    syncList.calls.reset();
    const nested = await workspace.open(path.join(directory, "child", "scratch.txt"), {
      pane: mainWindow.getEditorContainer().getActivePane(),
    });
    await local.model.queryWork?.promise;
    expect(syncList).not.toHaveBeenCalled();
    expect(local.model.getFilteredItems()[0].distance).toBe(1);
    expect(remote.model.workerPreparation).toBe(unchangedRemote);
    expect(remote.model.getFilteredItems()[0].distance).toBe(1);
    local.host.hide();
    await lumine.commands.dispatch(nested.getElement(), "fuzzy-files:toggle");
    await local.model.setQuery("second");
    expect(local.opening.item).toBe(nested);
    expect(local.model.getFilteredItems()[0].distance).toBe(2);
    expect(remote.model.workerPreparation).toBe(unchangedRemote);
  });
});
