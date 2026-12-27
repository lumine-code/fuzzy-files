const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { CompositeDisposable, WindowContributionRegistry } = require("lumine");

// What this package owns is the derivation on top of the project's file index:
// which paths become items, what those items look like, and what the list shows.
// Whether the index itself tracks the filesystem is core's spec, and driving a
// real recursive watcher from here would be the flakiest thing in the suite — so
// the index is stubbed and fed by hand.
describe("fuzzy-files as a file-index consumer", () => {
  let dir, main, workspaceElement, emit, indexed;

  const stubIndex = (t) => {
    indexed = [];
    let callback = null;
    let indexing = false;

    t.mock.method(lumine.project, "observeFilePaths", (fn) => {
      callback = fn;
      fn({ added: indexed.slice(), removed: [], indexing });
      return { dispose: () => (callback = null) };
    });
    t.mock.method(lumine.project, "getFilePaths", () => indexed.slice());
    t.mock.method(lumine.project, "isIndexing", () => indexing);
    const refreshFilePathsResult = Promise.resolve();
    t.mock.method(lumine.project, "refreshFilePaths", () => refreshFilePathsResult);

    emit = ({ added = [], removed = [], indexing: next = false }) => {
      indexing = next;
      indexed = indexed.filter((p) => !removed.includes(p)).concat(added);
      callback?.({ added, removed, indexing });
    };
    return (paths) => (indexed = paths);
  };

  // Package activation is eager; the finder itself is loaded only by an
  // operation that needs it. Which command matters: `toggle` opens the finder,
  // while `clear-recent` initializes the index without showing the list.
  const activate = async (command = "fuzzy-files:toggle") => {
    await lumine.packages.startPackage("fuzzy-files");
    const dispatch = lumine.commands.dispatch(workspaceElement, command);
    await dispatch;
    main = lumine.packages.getLoadedPackage("fuzzy-files").mainModule;
    return main;
  };

  beforeEach((t) => {
    dir = fs.realpathSync.native(globalThis.createTempDirectory("fuzzy-files-index-"));
    lumine.project.setPaths([dir]);
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);

    const seed = stubIndex(t);
    seed([
      path.join(dir, "beta.js"),
      path.join(dir, "alpha.js"),
      path.join(dir, "sub", "gamma.js"),
    ]);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
  });

  it("does not touch the index until the finder is first opened", async () => {
    await activate("fuzzy-files:clear-recent");
    // Activation alone must not build the project's index, or every window pays
    // for a crawl whether or not anyone opens the finder.
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 0);

    await lumine.commands.dispatch(workspaceElement, "fuzzy-files:toggle");
    assert.ok(lumine.project.observeFilePaths.mock.callCount() > 0);
  });

  describe("index status tiles", () => {
    let registrations;

    beforeEach(() => {
      registrations = new CompositeDisposable();
    });

    afterEach(async () => {
      registrations.dispose();
      await lumine.workspace.discardEditorWindows();
    });

    function statusBars() {
      const windows = new WindowContributionRegistry({ workspace: lumine.workspace });
      registrations.add(windows);
      const bars = new Map();
      const tiles = new Map();
      const service = {
        observeWindows(callback, { windows: scope = "main" } = {}) {
          return windows.observe({
            windows: scope,
            create(context) {
              const { window } = context;
              if (!bars.has(window)) {
                const items = new Set();
                tiles.set(window, items);
                bars.set(window, {
                  addRightTile({ item }) {
                    items.add(item);
                    return { destroy: () => items.delete(item) };
                  },
                });
              }
              return callback(bars.get(window), context);
            },
          });
        },
      };
      return { service, tiles };
    }

    function provide(service) {
      const registration = lumine.packages.serviceHub.provide("status-bar", "2.0.0", service);
      registrations.add(registration);
      return registration;
    }

    it("displays the shared crawl separately in current and future windows", async () => {
      const { service, tiles } = statusBars();
      provide(service);
      await activate("fuzzy-files:clear-recent");
      const local = lumine.workspace.getMainWindow();
      assert.equal(tiles.get(local).size, 0);
      assert.equal(lumine.project.observeFilePaths.mock.callCount(), 0);

      emit({ indexing: true });
      main.observeIndex();
      assert.equal([...tiles.get(local)][0].ownerDocument, local.getDocument());
      const detached = await lumine.workspace.openEditorWindow({ show: false });
      assert.equal([...tiles.get(detached)][0].ownerDocument, detached.getDocument());

      emit({ indexing: false });
      assert.equal(tiles.get(local).size, 0);
      assert.equal(tiles.get(detached).size, 0);

      emit({ indexing: true });
      await lumine.workspace.releaseEditorWindow(detached);
      assert.equal(tiles.get(detached).size, 0);
      assert.equal(tiles.get(local).size, 1);
      await lumine.packages.deactivatePackage("fuzzy-files");
      assert.equal(tiles.get(local).size, 0);
    });

    it("preserves duplicate leases and restores the previous window's status bar", async () => {
      await activate("fuzzy-files:clear-recent");
      main.observeIndex();
      emit({ indexing: true });
      const local = lumine.workspace.getMainWindow();
      const previous = statusBars();
      const first = provide(previous.service);
      const surviving = provide(previous.service);
      const duplicate = provide(previous.service);
      const originalTile = [...previous.tiles.get(local)][0];

      first.dispose();
      duplicate.dispose();
      assert.deepEqual([...previous.tiles.get(local)], [originalTile]);

      const current = statusBars();
      const replacement = provide(current.service);
      assert.equal(previous.tiles.get(local).size, 0);
      assert.equal(current.tiles.get(local).size, 1);

      replacement.dispose();
      assert.equal(current.tiles.get(local).size, 0);
      assert.equal(previous.tiles.get(local).size, 1);
      surviving.dispose();
      assert.equal(previous.tiles.get(local).size, 0);
    });
  });

  it("opens the finder when the core has no URI-change event", async () => {
    const subscribe = lumine.workspace.onDidChangePaneItemURI;
    lumine.workspace.onDidChangePaneItemURI = undefined;
    try {
      await activate();
      assert.equal(main.itemsByPath.size, 3);
    } finally {
      lumine.workspace.onDidChangePaneItemURI = subscribe;
    }
  });

  it("does not touch the index when its ignored names change before first open", async () => {
    await activate("fuzzy-files:clear-recent");
    lumine.config.set("fuzzy-files.ignoredNames", ["*.log"]);
    await main?.whenPrepared();
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 0);
    assert.equal(lumine.project.getFilePaths.mock.callCount(), 0);
  });

  it("derives an item for every indexed path", async () => {
    await activate();
    const item = main.itemsByPath.get(path.join(dir, "sub", "gamma.js"));
    assert.equal(item.pPath, dir);
    assert.equal(item.fPath, path.join("sub", "gamma.js"));
    assert.equal(item.aPath, path.join(dir, "sub", "gamma.js"));
    assert.equal(item.nPath, "gamma.js");
  });

  it("lists paths in order with an empty query", async () => {
    await activate();
    await main.materialize();
    assert.equal(main.selectList.getPlaceholderText(), "");
    assert.equal(main.selectList.getQuery(), "");
    // The index is unsorted, and this is the only place the order shows: the
    // first page of an unqueried list is otherwise arbitrary and reshuffles on
    // every crawl.
    assert.deepEqual(
      main.items.map((item) => item.fPath),
      ["alpha.js", "beta.js", path.join("sub", "gamma.js")],
    );
  });

  it("applies its own ignored names and not core's", async () => {
    await activate();
    lumine.config.set("fuzzy-files.ignoredNames", ["*.js"]);
    await main?.whenPrepared();
    assert.equal(main.itemsByPath.size, 0);

    lumine.config.set("fuzzy-files.ignoredNames", []);
    await main?.whenPrepared();
    assert.equal(main.itemsByPath.size, 3);

    // `core.ignoredNames` is the index's policy: whatever it excludes never
    // arrives, and re-applying it here with different matcher semantics could
    // hide a path the setting does not name.
    lumine.config.set("core.ignoredNames", ["*.js"]);
    assert.equal(main.itemsByPath.size, 3);
  });

  it("uses ignored-name directory semantics for descendants", async () => {
    await activate();
    lumine.config.set("fuzzy-files.ignoredNames", ["sub"]);
    await main?.whenPrepared();
    assert.equal(main.itemsByPath.has(path.join(dir, "sub", "gamma.js")), false);
    assert.equal(main.itemsByPath.size, 2);
  });

  it("adds and drops items as the index reports them", async () => {
    await activate();
    emit({ added: [path.join(dir, "delta.js")] });
    await main.whenPrepared();
    assert.equal(main.itemsByPath.has(path.join(dir, "delta.js")), true);

    emit({ removed: [path.join(dir, "alpha.js")] });
    await main.whenPrepared();
    assert.equal(main.itemsByPath.has(path.join(dir, "alpha.js")), false);
  });

  it("filters a path the index adds but this package excludes", async () => {
    await activate();
    lumine.config.set("fuzzy-files.ignoredNames", ["*.log"]);
    await main?.whenPrepared();
    emit({ added: [path.join(dir, "noisy.log")] });
    await main.whenPrepared();
    assert.equal(main.itemsByPath.has(path.join(dir, "noisy.log")), false);
  });

  it("counts what it lists, not what the index holds", async () => {
    await activate();
    lumine.config.set("fuzzy-files.ignoredNames", ["alpha.js"]);
    await main?.whenPrepared();
    assert.equal(main.infoLine(), "2 files in 1 project");
  });

  it("computes proximity to the active pane item without storing relative strings", async () => {
    await activate();
    const editorPath = path.join(dir, "sub", "gamma.js");
    fs.mkdirSync(path.dirname(editorPath), { recursive: true });
    fs.writeFileSync(editorPath, "");
    await lumine.workspace.open(editorPath);

    await main.materialize();
    const alpha = main.items.find((item) => item.aPath === path.join(dir, "alpha.js"));
    assert.equal(alpha.rPath, undefined);
    assert.equal(alpha.distance, 2);
  });

  it("publishes the initial settled snapshot once", async (t) => {
    await activate("fuzzy-files:clear-recent");
    const host = main.ensureFinder();
    const build = t.mock.method(host.getModel().model, "_buildRecords");
    await host.show();
    assert.equal(build.mock.callCount(), 1);
    assert.equal(host.getModel().getItemCount(), 3);
    assert.equal(host.getModel().isLoading(), false);
  });

  it("reopens without reconstructing records or restarting the filtering worker", async (t) => {
    await activate();
    const host = main.ensureFinder(),
      list = host.getModel();
    await list.workerPreparation?.promise;
    const records = list.model._records,
      preparation = list.workerPreparation;
    const build = t.mock.method(list.model, "_recordBuilder");
    host.hide();
    await host.show();
    assert.equal(list.model._records, records);
    assert.equal(list.workerPreparation, preparation);
    assert.equal(build.mock.callCount(), 0);
  });

  it("releases hidden list rows when the project closes", async () => {
    await activate();
    const host = main.ensureFinder();
    const list = host.getModel();
    await main.materialize();
    assert.equal(list.getItemCount(), 3);
    await host.hide();
    indexed = [];
    lumine.project.setPaths([]);
    await main.whenPrepared();
    assert.equal(main.itemsByPath.size, 0);
    assert.deepEqual(main.items, []);
    assert.equal(list.getItemCount(), 0);
    assert.equal(list.getSelectedItem(), null);
  });

  it("includes index changes that arrive while the opening snapshot is being prepared", async (t) => {
    await activate("fuzzy-files:clear-recent");
    const host = main.ensureFinder(),
      list = host.getModel();
    const prepare = list.prepareItems.bind(list);
    let release, began;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      began = resolve;
    });
    let first = true;
    t.mock.method(list, "prepareItems", async (...args) => {
      if (first) {
        first = false;
        began();
        await gate;
      }
      return prepare(...args);
    });
    const opening = host.show();
    await started;
    emit({ added: [path.join(dir, "late.js")] });
    release();
    await opening;
    assert.ok(
      list
        .getItems()
        .map((item) => item.nPath)
        .includes("late.js"),
    );
    assert.equal(list.getItemCount(), 4);
  });

  it("preserves depth weighting and modifier order after path metadata is prepared", async (t) => {
    await activate();
    const item = main.itemsByPath.get(path.join(dir, "sub", "gamma.js"));
    item.distance = 3;
    const modifier = t.mock.fn((score) => score * 2);
    main.scoreModifiers.push(modifier);
    try {
      const expected = 0.75 / (3 * Math.sqrt(2));
      assert.equal(main.modifyScore(0.75, item), expected * 2);
      globalThis.assertCalledWith(modifier, expected, item);
      item.fPath = "one/two/three/file.js";
      assert.equal(main.modifyScore(0.75, item), (0.75 / (3 * Math.sqrt(4))) * 2);
    } finally {
      main.scoreModifiers.splice(main.scoreModifiers.indexOf(modifier), 1);
    }
  });

  it("applies an index change arriving while the opening rows are rendering", async (t) => {
    await activate("fuzzy-files:clear-recent");
    const host = main.ensureFinder();
    const list = host.getModel();
    const publish = list.applySourcePublication.bind(list);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(
      list,
      "applySourcePublication",
      async (snapshot) => {
        await publish(snapshot);
        entered.resolve();
        await release.promise;
      },
      { times: 1 },
    );
    const opening = host.show();
    try {
      await entered.promise;
      emit({ removed: [path.join(dir, "alpha.js")] });
      await main.whenPrepared();
    } finally {
      release.resolve();
      await opening;
    }
    await globalThis.conditionPromise(() => !list.isLoading());
    assert.equal(list.getItemCount(), 2);
    assert.ok(!list.getItems().some((item) => item.nPath === "alpha.js"));
    assert.ok(
      list.getAvailableActions().find(({ command }) => command === "fuzzy-files:open").enabled,
    );
  });

  it("invalidates registered modifiers only when their state or registration changes", async (t) => {
    await activate();
    const list = main.ensureFinder().getModel();
    await list.setQuery("a");
    const preparation = list.workerPreparation;
    const index = main.fileIndex;
    const service = main.provideFuzzyFilesScoreModifier();
    let wanted = "gamma.js";
    const modifier = t.mock.fn((score, item) => (item.nPath === wanted ? score : 0));
    const registration = service.add(modifier);
    try {
      await list.queryWork?.promise;
      assert.deepEqual(
        list.getFilteredItems().map((item) => item.nPath),
        ["gamma.js"],
      );
      const calls = modifier.mock.callCount();
      await list.setQuery("a");
      assert.equal(modifier.mock.callCount(), calls);
      wanted = "alpha.js";
      await service.invalidate(modifier);
      assert.deepEqual(
        list.getFilteredItems().map((item) => item.nPath),
        ["alpha.js"],
      );
      assert.equal(list.workerPreparation, preparation);
      assert.equal(main.fileIndex, index);
      const updatedCalls = modifier.mock.callCount();
      await service.invalidate(() => 0);
      assert.equal(modifier.mock.callCount(), updatedCalls);
    } finally {
      registration.dispose();
      await list.queryWork?.promise;
    }
    assert.equal(list.getMatchCount(), 3);
    assert.ok(!main.scoreModifiers.includes(modifier));
  });

  it("does not publish an obsolete snapshot when exclusions replace the worker during preparation", async (t) => {
    await activate("fuzzy-files:clear-recent");
    const host = main.ensureFinder(),
      list = host.getModel();
    const prepare = list.prepareItems.bind(list);
    let release, began;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      began = resolve;
    });
    let first = true;
    t.mock.method(list, "prepareItems", async (...args) => {
      if (first) {
        first = false;
        began();
        await gate;
      }
      return prepare(...args);
    });
    const opening = host.show();
    await started;
    lumine.config.set("fuzzy-files.ignoredNames", ["alpha.js"]);
    await main.whenPrepared();
    release();
    await opening;
    assert.deepEqual(
      list.getItems().map((item) => item.nPath),
      ["beta.js", "gamma.js"],
    );
  });

  it("ignores a late preparation failure after a newer refresh has been published", async (t) => {
    await activate();
    const list = main.ensureFinder().getModel();
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const prepare = list.prepareItems.bind(list);
    const stub = t.mock.method(list, "prepareItems", () => {
      stub.mock.mockImplementation(prepare);
      entered.resolve();
      return gate.promise;
    });
    const stale = main.syncList();
    await entered.promise;
    await main.syncList();
    gate.reject(new Error("retired preparation"));
    await assert.doesNotReject(stale);
    assert.equal(list.getItemCount(), 3);
  });

  it("cancels a pending refresh when the package deactivates", async (t) => {
    await activate();
    const list = main.ensureFinder().getModel();
    const prepare = list.model.prepareItems.bind(list.model);
    let release, began, signal;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const started = new Promise((resolve) => {
      began = resolve;
    });
    t.mock.method(list.model, "prepareItems", async (items, options) => {
      signal = options.signal;
      began();
      await gate;
      return prepare(items, options);
    });
    const refresh = main.syncList();
    await started;
    await lumine.packages.deactivatePackage("fuzzy-files");
    release();
    await refresh;
    assert.equal(signal.aborted, true);
    assert.equal(main.fileIndex, null);
    assert.equal(main.finders.size, 0);
  });

  it("refreshes the shared index rather than a cache of its own", async () => {
    await activate();
    await main.selectList.runAction("fuzzy-files:refresh-index");
    assert.ok(lumine.project.refreshFilePaths.mock.callCount() > 0);
  });

  it("recreates a failed metadata helper when the user refreshes the finder", async () => {
    await activate();
    const previous = main.fileIndex;
    await previous.close(new Error("metadata helper failed"));
    await main.refresh();
    await main.selectList.reload();
    assert.notEqual(main.fileIndex, previous);
    assert.equal(main.selectList.getItemCount(), 3);
    assert.notEqual(main.selectList.getStatus()?.type, "error");
  });
});
