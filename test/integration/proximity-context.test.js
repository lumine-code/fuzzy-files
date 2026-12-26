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
    if (file) item.getPath = () => file;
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
});
