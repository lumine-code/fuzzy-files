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
