const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("File proximity command context", () => {
  let root, main, items, emit;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fuzzy-proximity-")));
    lumine.project.setPaths([root]);
    items = [];
    const paths = [path.join(root, "near", "alpha.txt"), path.join(root, "far", "alpha.txt")];
    t.mock.method(lumine.project, "observeFilePaths", (callback) => {
      emit = callback;
      callback({ added: paths, removed: [], indexing: false });
      return { dispose() {} };
    });
    t.mock.method(lumine.project, "isIndexing", () => false);
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
    for (const item of items) await lumine.workspace.paneForItem(item)?.destroyItem(item, true);
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmdirSync(root);
  });
  function addItem(pane, file) {
    const item = document.createElement("div");
    item.tabIndex = 0;
    item.getTitle = () => "Proximity fixture";
    if (file) {
      item.getPath = () => file;
      item.getURI = () => item.getPath();
    }
    items.push(item);
    pane.addItem(item);
    pane.activateItem(item);
    return item;
  }
  function distances(model) {
    return Object.fromEntries(model.getItems().map((item) => [item.fPath, item.distance]));
  }

  it("uses the invoking non-text item even when a different pane is active", async () => {
    const left = lumine.workspace.getActivePane();
    const origin = addItem(left, path.join(root, "near", "document.pdf"));
    const right = left.splitRight();
    addItem(right, path.join(root, "far", "image.png"));
    right.activate();
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    const record = main.finders.get(lumine.workspace.getMainWindow());
    assert.equal(record.opening.item, origin);
    assert.equal(record.opening.pane, left);
    assert.ok(!record.opening.editor);
    assert.deepEqual(distances(record.model), {
      [path.join("near", "alpha.txt")]: 1,
      [path.join("far", "alpha.txt")]: 3,
    });
  });

  it("ignores unrelated URI notifications without reading the invoking path", async (t) => {
    const origin = addItem(
      lumine.workspace.getActivePane(),
      path.join(root, "near", "document.pdf"),
    );
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    const read = t.mock.method(origin, "getPath");
    main.activeItemPathChanged(document.createElement("div"));
    assert.equal(read.mock.callCount(), 0);
    main.activeItemPathChanged(origin);
    assert.equal(read.mock.callCount(), 1);
  });

  it("applies no proximity bonus when the invoking item has no path", async () => {
    const pane = lumine.workspace.getActivePane();
    addItem(pane, path.join(root, "near", "previous.pdf"));
    const origin = addItem(pane);
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    assert.equal(
      main.selectList.getItems().every((item) => item.distance === 1),
      true,
    );
    assert.equal(main.finders.get(lumine.workspace.getMainWindow()).opening.item, origin);
  });

  it("discards a directory refresh if the invoking item moves back before publication", async (t) => {
    const pane = lumine.workspace.getActivePane();
    const original = path.join(root, "near", "document.pdf");
    const origin = addItem(pane, original);
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    const model = main.selectList;
    await model.setQuery("alpha");
    const sync = t.mock.method(main, "syncList");
    for (const file of [path.join(root, "far", "document.pdf"), original]) {
      origin.getPath = () => file;
      lumine.workspace.didChangePaneItemURI(origin, pane);
    }
    assert.ok(sync.mock.callCount() > 0);
    await Promise.all(sync.mock.calls.map(({ result }) => result));
    assert.equal(model.getQuery(), "alpha");
    assert.equal(distances(model)[path.join("near", "alpha.txt")], 1);
    assert.equal(model.getFilteredItems()[0].fPath, path.join("near", "alpha.txt"));
  });

  it("keeps the previous rows inert through a cancelled reopen and a new snapshot", async (t) => {
    const origin = addItem(
      lumine.workspace.getActivePane(),
      path.join(root, "near", "document.pdf"),
    );
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    const host = main.selectListHost;
    const model = host.getModel();
    const old = model.getSelectedItem();
    host.hide();
    emit({ added: [], removed: [old.aPath], indexing: false });
    await main.whenPrepared();
    const trash = t.mock.method(lumine.shell, "trashItem", async () => {});
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const snapshot = main.fileIndex.snapshot.bind(main.fileIndex);
    const read = t.mock.method(main.fileIndex, "snapshot", async (...args) => {
      started.resolve();
      await resume.promise;
      return snapshot(...args);
    });
    const opening = host.show();
    try {
      await started.promise;
      assert.equal(model.getSelectedItem(), old);
      assert.equal((await model.runAction("fuzzy-files:trash")).status, "disabled");
      assert.equal(trash.mock.callCount(), 0);
      assert.ok(host.isVisible());
      host.hide();
      read.mock.restore();
      await host.show();
    } finally {
      resume.resolve();
      await opening;
    }
    assert.equal(model.getItemCount(), 1);
    assert.notEqual(model.getSelectedItem().aPath, old.aPath);
    assert.ok(
      model.getAvailableActions().find(({ command }) => command === "fuzzy-files:trash").enabled,
    );
  });

  it("refreshes proximity after the invoking item moves and clears caches on index changes", async () => {
    const origin = addItem(
      lumine.workspace.getActivePane(),
      path.join(root, "near", "document.pdf"),
    );
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    const record = main.finders.get(lumine.workspace.getMainWindow());
    const original = record.snapshot;
    assert.equal(original.items.length, 2);
    origin.getPath = () => path.join(root, "far", "document.pdf");
    main.activeItemPathChanged();
    await main.syncList({}, record.window);
    assert.notEqual(record.snapshot, original);
    assert.equal(distances(record.model)[path.join("far", "alpha.txt")], 1);
    const current = record.snapshot;
    emit({ added: [], removed: [path.join(root, "near", "alpha.txt")], indexing: false });
    await main.whenPrepared();
    assert.equal(record.snapshot.items.length, 1);
    assert.equal(
      record.snapshot.items[0],
      current.items.find((item) => item.fPath === path.join("far", "alpha.txt")),
    );
  });

  it("refreshes a suspended finder only when its index changed", async (t) => {
    const origin = addItem(lumine.workspace.getActivePane(), path.join(root, "near", "doc.pdf"));
    await lumine.commands.dispatch(origin, "fuzzy-files:toggle");
    const model = main.selectList;
    await model.setQuery("alpha");
    const reload = t.mock.method(model, "reload");
    const step = lumine.workspace.addInputDialog({});
    try {
      await step.show({ crumb: "Actions" });
      assert.ok(lumine.workspace.popModal());
      assert.equal(reload.mock.callCount(), 0);
      await step.show({ crumb: "Actions" });
      emit({ added: [], removed: [path.join(root, "near", "alpha.txt")], indexing: false });
      await main.whenPrepared();
      assert.ok(lumine.workspace.popModal());
      assert.equal(reload.mock.callCount(), 1);
      await reload.mock.calls[0].result;
      assert.equal(model.getQuery(), "alpha");
      assert.equal(model.getItemCount(), 1);
      assert.equal(model.getSelectedItem().fPath, path.join("far", "alpha.txt"));
    } finally {
      await step.destroy();
    }
  });
});
