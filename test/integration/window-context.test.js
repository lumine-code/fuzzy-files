const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("window-local file finders", () => {
  let directory;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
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

  it("pages one path snapshot for two finders in the same directory", async (t) => {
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

    const request = t.mock.method(main.fileIndex, "request");
    const paths = Array.from({ length: 8194 }, (_, index) =>
      path.join(directory, "nested", `data-${index}.txt`),
    );
    await main.queueIndexChanges(paths, []);

    assert.equal(
      request.mock.calls.map((call) => call.arguments).filter(([type]) => type === "page").length,
      2,
    );
    assert.equal(local.snapshot.items === remote.snapshot.items, true);
    assert.equal(local.model.workerPreparation.client, remote.model.workerPreparation.client);
    assert.equal(local.model.model._records, remote.model.model._records);
    assert.equal(
      local.model.workerPreparation.rankings === remote.model.workerPreparation.rankings,
      false,
    );
    assert.deepEqual(
      local.snapshot.items.map(({ aPath }) => aPath),
      [first.getPath(), second.getPath(), ...paths].sort(),
    );
    assert.equal(local.snapshot.items.find(({ aPath }) => aPath === first.getPath()).distance, 1);
    assert.equal(local.snapshot.items.find(({ aPath }) => aPath === paths[0]).distance, 2);
    assert.equal(local.model.getQuery(), "second");
    assert.equal(remote.model.getQuery(), "first");
  });

  it("keeps independent queries and opens splits in the invoking window", async (t) => {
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
    assert.equal(local.host.isVisible(), true);
    assert.equal(remote.host.isVisible(), true);
    assert.equal(remote.model.getElement().ownerDocument, extra.getDocument());
    await local.model.setQuery("second");
    await remote.model.setQuery("first");
    assert.equal(local.model.getQuery(), "second");
    assert.equal(remote.model.getQuery(), "first");
    const remoteWorker = remote.model.workerPreparation;
    const syncList = t.mock.method(main, "syncList");
    await local.model.selectItem(
      local.model.getItems().find((item) => item.aPath === second.getPath()),
    );
    await local.model.runAction("fuzzy-files:split-right");
    assert.equal(mainWindow.getEditorContainer().getPanes().length, 2);
    assert.equal(extra.getEditorContainer().getPanes().length, 1);
    assert.equal(syncList.mock.callCount(), 0);
    assert.equal(remote.model.isFiltering(), false);
    assert.equal(remote.model.workerPreparation, remoteWorker);
    await remote.model.selectItem(
      remote.model.getItems().find((item) => item.aPath === first.getPath()),
    );
    await remote.model.runAction("fuzzy-files:open");
    assert.equal(
      extra.getEditorContainer().getActiveEmbeddedTextEditor().getPath(),
      first.getPath(),
    );
    assert.deepEqual(local.model.getRecentItemIds(), remote.model.getRecentItemIds());

    await local.host.show({ query: "second" });
    await remote.host.show({ query: "first" });
    const unchangedRemote = remote.model.workerPreparation;
    syncList.mock.resetCalls();
    const nested = await workspace.open(path.join(directory, "child", "scratch.txt"), {
      pane: mainWindow.getEditorContainer().getActivePane(),
    });
    await local.model.queryWork?.promise;
    assert.equal(syncList.mock.callCount(), 0);
    assert.equal(local.model.getFilteredItems()[0].distance, 1);
    assert.equal(remote.model.workerPreparation, unchangedRemote);
    assert.equal(remote.model.getFilteredItems()[0].distance, 1);
    local.host.hide();
    await lumine.commands.dispatch(nested.getElement(), "fuzzy-files:toggle");
    await local.model.setQuery("second");
    assert.equal(local.opening.item, nested);
    assert.equal(local.model.getFilteredItems()[0].distance, 2);
    assert.equal(remote.model.workerPreparation, unchangedRemote);
  });
});
