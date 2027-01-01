const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

describe("the shared finder and path-completion source", () => {
  let main, provider, editor, root, callbacks, paths, disposed;

  beforeEach(async (t) => {
    await lumine.packages.activatePackage("language-text");
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fuzzy-files-source-")));
    callbacks = new Set();
    paths = [path.join(root, "current.js"), path.join(root, "asset.png")];
    disposed = 0;
    lumine.project.setPaths([root]);
    lumine.config.set("fuzzy-files.ignoredNames", []);
    globalThis.attachToDOM(lumine.workspace.getElement());
    t.mock.method(lumine.project, "observeFilePaths", (callback) => {
      callbacks.add(callback);
      callback({ added: paths.slice(), removed: [], indexing: false });
      return {
        dispose() {
          callbacks.delete(callback);
          disposed++;
        },
      };
    });
    t.mock.method(lumine.project, "getFilePaths", () => paths.slice());
    t.mock.method(lumine.project, "isIndexing", () => false);
    const refreshFilePathsResult = Promise.resolve();
    t.mock.method(lumine.project, "refreshFilePaths", () => refreshFilePathsResult);
    const pack = await lumine.packages.startPackage("fuzzy-files");
    main = pack.mainModule;
    provider = main.provideAutocomplete();
    editor = await lumine.workspace.open(paths[0]);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
    editor?.destroy();
    // The fixture is an empty directory created by this suite; no recursive
    // cleanup is needed and no editor saves the virtual files into it.
    fs.rmdirSync(root);
  });

  function request(text, target = editor) {
    target.setText(text);
    target.setCursorBufferPosition([0, Infinity]);
    return provider.getSuggestions({
      editor: target,
      bufferPosition: target.getCursorBufferPosition(),
      scopeDescriptor: { getScopesArray: () => ["source.js"] },
      prefix: "",
    });
  }

  function pythonRequest(text) {
    editor.setText(text);
    editor.setCursorBufferPosition([0, Infinity]);
    return provider.getSuggestions({
      editor,
      bufferPosition: editor.getCursorBufferPosition(),
      scopeDescriptor: { getScopesArray: () => ["source.python"] },
    });
  }

  function emit(added, removed = []) {
    paths = paths.filter((file) => !removed.includes(file)).concat(added);
    for (const callback of callbacks) callback({ added, removed, indexing: false });
  }

  async function prepareMany() {
    paths.push(
      ...Array.from({ length: 2048 }, (_, i) => path.join(root, "docs", "row-" + i + ".md")),
    );
    await provider.loadProvider();
    main.observeIndex();
    await main.whenPrepared();
    assert.equal(main.itemsByPath.size, paths.length);
    return main.fileIndex;
  }

  it("uses the prepared index for large path requests and returns only the best rows", async (t) => {
    const names = Array.from({ length: 32 }, (_, i) => "asset-" + (99 - i) + ".js");
    paths = names.map((name) => path.join(root, name));
    paths.push(path.join(root, "asset.js"));
    const index = await prepareMany();
    const send = t.mock.method(index, "request");
    const scan = t.mock.method(main.itemsByPath, "values");
    const results = await request("require('./asset");
    assert.equal(scan.mock.callCount(), 0);
    assert.deepEqual(
      results.map((r) => r.displayText),
      ["asset.js", ...names.slice(0, 9)],
    );
    assert.equal(results[0].text, "./asset");
    assert.equal(results[0].replacementPrefix, "./asset");
    const reads = send.mock.calls.filter((call) => call.arguments[0] === "matchPaths");
    assert.equal(reads.length, 1);
    assert.equal((await reads[0].result).length, 10);
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
  });

  it("retries a path lookup if the worker reply belongs to a previous index revision", async (t) => {
    const index = await prepareMany();
    const send = index.request;
    let reads = 0;
    t.mock.method(index, "request", async function (type, data) {
      const result = await send.call(this, type, data);
      if (type === "matchPaths" && ++reads === 1) {
        emit([path.join(root, "asset-final.js")], [path.join(root, "asset.png")]);
      }
      return result;
    });
    const results = await request("require('./asset");
    assert.deepEqual(
      results.map((r) => r.text),
      ["./asset-final"],
    );
    assert.equal(reads, 2);
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
  });

  it("applies insertion rewrites only after all matching scopes agree on the index", async (t) => {
    const index = await prepareMany();
    const loaded = await provider.loadProvider();
    const first = t.mock.fn(() => ".first");
    const second = t.mock.fn(() => ".second");
    loaded.scopes = [first, second].map((rewrite) => ({
      scopes: "*",
      pathSyntax: true,
      replaceOnInsert: [["\\.(png|js)$", rewrite]],
    }));
    const send = index.request;
    let reads = 0;
    t.mock.method(index, "request", async function (type, data) {
      const result = await send.call(this, type, data);
      if (type === "matchPaths" && ++reads === 2) {
        emit([path.join(root, "asset-final.js")], [path.join(root, "asset.png")]);
      }
      return result;
    });
    const results = await request("// ./asset");
    assert.deepEqual(
      results.map((r) => r.text),
      ["./asset-final.first", "./asset-final.second"],
    );
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 1);
  });

  it("does not revive candidates removed by a change in ignored names", async (t) => {
    const index = await prepareMany();
    const send = index.request;
    t.mock.method(index, "request", async function (type, data) {
      const result = await send.call(this, type, data);
      if (type === "matchPaths") lumine.config.set("fuzzy-files.ignoredNames", ["*.png"]);
      return result;
    });
    assert.deepEqual(await request("// ./asset"), []);
    assert.ok(main.fileIndex !== index, "the previous file index was retired");
    assert.equal(main.itemsByPath.has(path.join(root, "asset.png")), false);
  });

  it("cancels a queued scan and releases the active caller while the worker is busy", async (t) => {
    const index = await prepareMany();
    const original = index.request;
    const first = Promise.withResolvers();
    const release = Promise.withResolvers();
    let scans = 0;
    t.mock.method(index, "request", async function (type, data) {
      if (type === "matchPaths" && ++scans === 1) {
        first.resolve(true);
        await release.promise;
      }
      return original.call(this, type, data);
    });
    const a = request("// ./unused");
    try {
      assert.equal(await Promise.race([first.promise, a.then(() => false)]), true);
      const queued = request("// ./unused2");
      assert.deepEqual(await a, []);
      await new Promise((resolve) => setImmediate(resolve));
      const last = request("// ./asset");
      assert.deepEqual(await queued, []);
      assert.equal(scans, 1);
      release.resolve();
      const results = await last;
      assert.deepEqual(
        results.map((r) => r.text),
        ["./asset.png"],
      );
      assert.equal(scans, 2);
    } finally {
      release.resolve();
    }
  });

  it("keeps a failed completion independent of the picker and later lookups", async (t) => {
    const index = await prepareMany();
    const original = index.request;
    let reject = true;
    t.mock.method(index, "request", async function (type, data) {
      if (type === "matchPaths" && reject) {
        reject = false;
        throw new Error("failed path lookup");
      }
      return original.call(this, type, data);
    });
    await assert.rejects(request("// ./asset"), /failed path lookup/);
    const snapshot = await main.loadListSource();
    assert.equal(snapshot.items.length, paths.length);
    assert.deepEqual(
      (await request("// ./asset")).map((r) => r.text),
      ["./asset.png"],
    );
  });

  it("retires a completion on path configuration changes before insertion rewriting", async (t) => {
    const index = await prepareMany();
    const rewrite = t.mock.fn(() => ".js");
    const loaded = await provider.loadProvider();
    loaded.scopes = [{ scopes: "*", pathSyntax: true, replaceOnInsert: [["\\.png$", rewrite]] }];
    const original = index.request;
    t.mock.method(index, "request", async function (type, data) {
      const result = await original.call(this, type, data);
      if (type === "matchPaths")
        lumine.config.set("fuzzy-files.pathCompletion.ignoreBuiltinScopes", true);
      return result;
    });
    assert.deepEqual(await request("// ./asset"), []);
    assert.equal(rewrite.mock.callCount(), 0);
  });

  it("discards a late reply when the completion package is unloaded", async (t) => {
    const index = await prepareMany();
    const original = index.request;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(index, "request", async function (type, data) {
      const result = await original.call(this, type, data);
      if (type === "matchPaths") {
        entered.resolve(true);
        await release.promise;
      }
      return result;
    });
    const pending = request("// ./asset");
    try {
      assert.equal(await Promise.race([entered.promise, pending.then(() => false)]), true);
      await lumine.packages.deactivatePackage("fuzzy-files");
      assert.deepEqual(await pending, []);
      assert.equal(disposed, 1);
    } finally {
      release.resolve();
    }
  });

  it("publishes a provider without constructing the finder or subscribing", () => {
    assert.equal(main.selectListHost, null);
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 0);
  });

  it("does not read completion text for a document without a relative path", async (t) => {
    const untitled = await lumine.workspace.open();
    const read = t.mock.method(untitled, "getTextInRange");
    const load = t.mock.method(provider, "importProvider");
    try {
      assert.deepEqual(await request("require('./asset", untitled), []);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(load.mock.callCount(), 0);
      assert.equal(lumine.project.observeFilePaths.mock.callCount(), 0);
    } finally {
      untitled.destroy();
    }
  });

  for (const keyword of ["import", "from"]) {
    it("keeps ordinary words cold until Python " + keyword + " has a separator", async (t) => {
      paths = [path.join(root, "asset.py")];
      const load = t.mock.method(provider, "importProvider");
      for (const text of ["    scalex", "\tzażółć_2", keyword]) {
        assert.deepEqual(await pythonRequest(text), []);
      }
      assert.equal(load.mock.callCount(), 0);
      assert.equal(main.indexSubscription, null);
      const [suggestion] = await pythonRequest("    " + keyword + " ass");
      assert.equal(load.mock.callCount(), 1);
      assert.equal(suggestion.text, "asset");
      assert.equal(suggestion.replacementPrefix, "ass");
    });
  }

  for (const prefixes of [["^as"], undefined]) {
    it("honors a custom scope " + (prefixes ? "matching a word" : "without a prefix"), async () => {
      assert.deepEqual(await pythonRequest("asset"), []);
      const scope = { scopes: "source.python" };
      if (prefixes) scope.prefixes = prefixes;
      lumine.config.set("fuzzy-files.pathCompletion.scopes", [scope]);
      const suggestions = await pythonRequest("asset");
      const asset = suggestions.find((item) => item.displayText === "asset.png");
      assert.equal(asset.replacementPrefix, prefixes ? "set" : "");
    });
  }

  it("rechecks the context limit if it shrinks during import", async (t) => {
    const load = t.mock.method(provider, "importProvider");
    const pending = pythonRequest("import ass");
    assert.equal(load.mock.callCount(), 1);
    lumine.config.set("fuzzy-files.pathCompletion.maximumContextLength", 5);
    assert.deepEqual(await pending, []);
    assert.equal(main.indexSubscription, null);
  });

  it("uses scopes added during import with the original line read", async (t) => {
    const read = t.mock.method(editor, "getTextInRange");
    const pending = pythonRequest("find:asset");
    lumine.config.set("fuzzy-files.pathCompletion.scopes", [
      { scopes: "source.python", prefixes: "^find:" },
    ]);
    const [suggestion] = await pending;
    assert.equal(suggestion.displayText, "asset.png");
    assert.equal(read.mock.callCount(), 1);
  });

  it("retains the best ten in stable order and rewrites only those insertions", async (t) => {
    const rewrite = t.mock.fn(() => ".mjs");
    const loaded = await provider.loadProvider();
    loaded.scopes = [{ scopes: "*", pathSyntax: true, replaceOnInsert: [["\\.js$", rewrite]] }];
    const names = Array.from({ length: 60 }, (_, index) => `asset-${99 - index}.js`);
    paths = [...names, "asset.js"].map((name) => path.join(root, name));
    const results = await request("// ./asset");
    assert.deepEqual(
      results.map(({ displayText }) => displayText),
      ["asset.js", ...names.slice(0, 9)],
    );
    assert.equal(results[0].text, "./asset.mjs");
    assert.equal(rewrite.mock.callCount(), 10);
  });

  it("keeps the source lazy outside a path context and while disabled", async () => {
    assert.deepEqual(await request("const value = 1"), []);
    lumine.config.set("fuzzy-files.pathCompletion.enabled", false);
    assert.deepEqual(await request("require('./asset"), []);
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 0);
    lumine.config.set("fuzzy-files.pathCompletion.enabled", true);
    assert.equal((await request("require('./asset"))[0].text, "./asset.png");
  });

  it("shares one subscription when completion is used before the finder", async () => {
    const suggestions = await request("require('./asset");
    assert.deepEqual(
      suggestions.map(({ text }) => text),
      ["./asset.png"],
    );
    assert.equal(main.selectListHost, null);
    await main.loadListSource();
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
    assert.ok(main.items.map(({ aPath }) => aPath).includes(path.join(root, "asset.png")));
  });

  it("shares one subscription when the finder is used before completion", async () => {
    await main.loadListSource();
    await request("// ./asset");
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
  });

  it("uses the same observer for overlapping finder loads during a refresh", async (t) => {
    await request("// ./asset");
    // A refresh can start before the next change updates the observer's status.
    lumine.project.isIndexing.mock.mockImplementation(() => true);
    const snapshot = t.mock.method(main, "listSnapshot");
    const controller = new AbortController();
    const cancelled = main.loadListSource(controller.signal);
    const kept = main.loadListSource();
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
    assert.equal(snapshot.mock.callCount(), 0);

    controller.abort();
    await assert.rejects(
      cancelled,
      (error) => error instanceof Error && error.message === "File indexing was cancelled.",
    );
    assert.equal(snapshot.mock.callCount(), 0);

    lumine.project.isIndexing.mock.mockImplementation(() => false);
    emit([]);
    assert.deepEqual(
      (await kept).items.map(({ aPath }) => aPath),
      [...paths].sort(),
    );
    assert.equal(snapshot.mock.callCount(), 1);
  });

  it("cancels pending index waiters when their package deactivates", async () => {
    lumine.project.isIndexing.mock.mockImplementation(() => true);
    const pending = main.whenIndexed();
    const rejection = assert.rejects(pending, { message: "File indexing was cancelled." });

    await lumine.packages.deactivatePackage("fuzzy-files");
    assert.equal(disposed, 1);
    await rejection;

    lumine.project.isIndexing.mock.mockImplementation(() => false);
    const next = await lumine.packages.startPackage("fuzzy-files");
    main = next.mainModule;
    await main.whenIndexed();
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 2);
  });

  it("applies ignored names to both surfaces without refreshing the index", async () => {
    await request("// ./asset");
    lumine.config.set("fuzzy-files.ignoredNames", ["*.png"]);
    assert.deepEqual(await request("// ./asset"), []);
    assert.deepEqual(
      (await main.loadListSource()).items.map(({ nPath }) => nPath),
      ["current.js"],
    );
    lumine.config.set("fuzzy-files.ignoredNames", []);
    assert.equal((await request("// ./asset"))[0].text, "./asset.png");
    assert.equal(lumine.project.refreshFilePaths.mock.callCount(), 0);
  });

  it("updates both surfaces as files are added and removed", async () => {
    await request("// ./asset");
    const added = path.join(root, "new-file.txt");
    emit([added], [path.join(root, "asset.png")]);
    assert.deepEqual(await request("// ./asset"), []);
    assert.equal((await request("// ./new-file"))[0].text, "./new-file.txt");
    assert.ok((await main.loadListSource()).items.map(({ aPath }) => aPath).includes(added));
  });

  it("resolves paths from the request editor independently of finder context", async () => {
    const nestedEditor = await lumine.workspace.open(path.join(root, "sub", "other.js"));
    await main.loadListSource();
    const asset = main.items.find((item) => item.aPath === path.join(root, "asset.png"));
    assert.equal(asset.distance, 2);
    assert.equal((await request("// ./asset", editor))[0].text, "./asset.png");
    assert.equal((await request("// ../asset", nestedEditor))[0].text, "../asset.png");
    nestedEditor.destroy();
  });

  it("preserves the shared source when autocomplete is deactivated and reactivated", async () => {
    await lumine.packages.startPackage("autocomplete");
    await request("// ./asset");
    await lumine.packages.deactivatePackage("autocomplete");
    assert.equal(disposed, 0);
    assert.equal(main.itemsByPath.size, 2);
    await lumine.packages.startPackage("autocomplete");
    assert.equal(main.provideAutocomplete(), provider);
    assert.equal((await request("// ./asset"))[0].text, "./asset.png");
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
    await lumine.packages.deactivatePackage("autocomplete");
  });

  it("disposes the shared source when its owning package is deactivated", async () => {
    await request("// ./asset");
    const previousProvider = provider;
    await lumine.packages.deactivatePackage("fuzzy-files");
    assert.equal(disposed, 1);
    assert.equal(main.itemsByPath.size, 0);
    const next = await lumine.packages.startPackage("fuzzy-files");
    main = next.mainModule;
    provider = main.provideAutocomplete();
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 1);
    assert.equal((await request("// ./asset"))[0].text, "./asset.png");
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 2);
    assert.deepEqual(
      await previousProvider.getSuggestions({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
        scopeDescriptor: { getScopesArray: () => ["source.js"] },
        prefix: "",
      }),
      [],
    );
    assert.equal(lumine.project.observeFilePaths.mock.callCount(), 2);
  });
});
