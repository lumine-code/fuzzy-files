const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("lazy path completion imports", () => {
  let main, provider, editor;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    provider = main.provideAutocomplete();
    const root = globalThis.createTempDirectory("fuzzy-files-lazy-");
    editor = await lumine.workspace.open(path.join(root, "current.txt"));
    editor.setText("./asset");
    editor.setCursorBufferPosition([0, Infinity]);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
    editor?.destroy();
  });

  function request(signal) {
    return {
      editor,
      bufferPosition: editor.getCursorBufferPosition(),
      scopeDescriptor: { getScopesArray: () => ["source.js"] },
      prefix: "",
      signal,
    };
  }

  it("keeps the first parser import out of expressions, calls and numeric tables", async (t) => {
    const load = t.mock.method(provider, "importProvider");
    const previous = t.mock.method(editor, "getTextInRange");
    for (const text of [
      "   αλγεβρα",
      "let name = αλγεβρα + score.total",
      "const total = a < b && c > d",
      "result = table[0].mean(variance",
      "values = " + Array.from({ length: 500 }, (_, i) => i).join(", "),
      "    # an ordinary comment",
      "cost = a / b",
      "array[i] = paths.join(user",
    ]) {
      editor.setText(text);
      editor.setCursorBufferPosition([0, Infinity]);
      const calls = previous.mock.callCount();
      assert.deepEqual(await provider.getSuggestions(request()), []);
      assert.equal(previous.mock.callCount() - calls, 1);
      assert.equal(load.mock.callCount(), 0, text.slice(0, 40));
    }
  });

  it("ignores an aborted request even if a custom rule is added before it settles", async (t) => {
    const load = t.mock.method(provider, "importProvider");
    editor.setText("find:asset");
    editor.setCursorBufferPosition([0, Infinity]);
    const controller = new AbortController();
    const pending = provider.getSuggestions(request(controller.signal));
    lumine.config.set("fuzzy-files.pathCompletion.scopes", [
      { scopes: "source.js", prefixes: ["^find:"] },
    ]);
    controller.abort();
    assert.deepEqual(await pending, []);
    assert.equal(load.mock.callCount(), 0);
    assert.equal(main.indexSubscription, null);
  });

  it("retains the relative, quoted and language-specific triggers before the first import", async (t) => {
    const load = t.mock.method(provider, "loadProvider", async () => null);
    for (const text of [
      "./assets",
      "../dist",
      "x = ..\\src",
      "require('module",
      'import "library',
      "import(`part",
      " @import'theme",
      "require'common",
      "define(['dep",
      "include_once('relative",
      'require_once "doc',
      "src = 'asset",
      "define ['dep",
      "source.lazy = import('./module",
      "@import url(images",
      "#include <header",
      "  #INCLUDE\t<dir",
      " @IMPORT theme",
      "background:URL(icon",
      " import project.",
      "  from\tsource",
      'href="docs',
      "open('../file",
      "@import('path",
    ]) {
      editor.setText(text);
      editor.setCursorBufferPosition([0, Infinity]);
      const previous = load.mock.callCount();
      await provider.getSuggestions(request());
      assert.equal(load.mock.callCount() - previous, 1, text);
    }
    lumine.config.set("fuzzy-files.pathCompletion.scopes", [
      { scopes: "source.js", prefixes: ["^foo="] },
    ]);
    editor.setText("foo=abc");
    editor.setCursorBufferPosition([0, Infinity]);
    const previous = load.mock.callCount();
    await provider.getSuggestions(request());
    assert.equal(load.mock.callCount() - previous, 1, "custom path prefix");
  });

  it("publishes metadata synchronously and shares the first native import", async (t) => {
    assert.equal(provider.scopeSelector, "*");
    assert.equal(provider.suggestionPriority, 3);
    assert.equal(provider.provider, null);
    t.mock.method(provider, "importProvider");
    const [first, second] = await Promise.all([provider.loadProvider(), provider.loadProvider()]);
    assert.equal(first, second);
    assert.equal(provider.importProvider.mock.callCount(), 1);
    const PathsProvider = require("../../lib/paths-provider");
    assert.equal(first instanceof PathsProvider, true);
    assert.equal(main.indexSubscription, null);
  });

  it("does not import while completion is disabled or the request is aborted", async (t) => {
    t.mock.method(provider, "importProvider");
    lumine.config.set("fuzzy-files.pathCompletion.enabled", false);
    assert.deepEqual(await provider.getSuggestions(request()), []);
    lumine.config.set("fuzzy-files.pathCompletion.enabled", true);
    assert.deepEqual(await provider.getSuggestions(request(AbortSignal.abort())), []);
    assert.equal(provider.importProvider.mock.callCount(), 0);
  });

  it("drops a pending request when its package generation is retired", async (t) => {
    const PathsProvider = await provider.importProvider();
    let release;
    const importProviderResult = new Promise((resolve) => (release = () => resolve(PathsProvider)));
    t.mock.method(provider, "importProvider", () => importProviderResult);
    t.mock.method(main, "observeIndex");
    const pending = provider.getSuggestions(request());
    assert.equal(provider.importProvider.mock.callCount(), 1);
    await lumine.packages.deactivatePackage("fuzzy-files");
    // A loader that never finishes must not keep the retired completion alive.
    const retired = await Promise.race([pending, new Promise((resolve) => setImmediate(resolve))]);
    assert.deepEqual(retired, []);
    release();
    assert.deepEqual(await pending, []);
    assert.equal(provider.provider, null);
    assert.equal(main.observeIndex.mock.callCount(), 0);
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    assert.notEqual(main.provideAutocomplete(), provider);
  });

  it("does not consult a destroyed editor after a pending import", async (t) => {
    const PathsProvider = await provider.importProvider();
    let release;
    const importProviderResult2 = new Promise(
      (resolve) => (release = () => resolve(PathsProvider)),
    );
    t.mock.method(provider, "importProvider", () => importProviderResult2);
    const pending = provider.getSuggestions(request());
    assert.equal(provider.importProvider.mock.callCount(), 1);
    editor.destroy();
    release();
    assert.deepEqual(await pending, []);
    assert.equal(main.indexSubscription, null);
  });

  it("does not consult the index when a request is aborted during import", async (t) => {
    const PathsProvider = await provider.importProvider();
    let release;
    const importProviderResult3 = new Promise(
      (resolve) => (release = () => resolve(PathsProvider)),
    );
    t.mock.method(provider, "importProvider", () => importProviderResult3);
    const controller = new AbortController();
    const pending = provider.getSuggestions(request(controller.signal));
    assert.equal(provider.importProvider.mock.callCount(), 1);
    controller.abort();
    release();
    assert.deepEqual(await pending, []);
    assert.equal(main.indexSubscription, null);
  });

  it("retries a failed import and reads the latest scope configuration", async (t) => {
    const PathsProvider = await provider.importProvider();
    const importProviderFailure = new Error("Held import failed");
    t.mock.method(provider, "importProvider", () => Promise.reject(importProviderFailure));
    await assert.rejects(
      provider.loadProvider(),
      (error) => error instanceof Error && error.message === "Held import failed",
    );
    lumine.config.set("fuzzy-files.pathCompletion.ignoreBuiltinScopes", true);
    lumine.config.set("fuzzy-files.pathCompletion.scopes", [{ scopes: "source.test" }]);
    const mockResult = PathsProvider;
    provider.importProvider.mock.mockImplementation(async () => mockResult);
    const loaded = await provider.loadProvider();
    assert.deepEqual(loaded.scopes, [{ scopes: "source.test" }]);
    assert.equal(provider.importProvider.mock.callCount(), 2);
  });
});
