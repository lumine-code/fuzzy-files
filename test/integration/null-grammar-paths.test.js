const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const { CompositeDisposable } = require("lumine");
const PathsProvider = require("../../lib/paths-provider");
const LazyPathsProvider = require("../../lib/lazy-paths-provider");

describe("path completion document ownership", () => {
  let editor, grammar, source, provider, oldPaths;
  beforeEach(async (t) => {
    await lumine.packages.activatePackage("language-text");
    oldPaths = lumine.project.getPaths();
    lumine.project.setPaths([os.tmpdir()]);
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "none-path-current.txt"));
    editor.setText('"./');
    editor.setCursorBufferPosition([0, 3]);
    grammar = editor.getGrammar();
    source = {
      disposables: new CompositeDisposable(),
      activationGeneration: 1,
      itemsByPath: new Map([["fixture", { aPath: path.join(os.tmpdir(), "target.txt") }]]),
      observeIndex: t.mock.fn(),
      whenPrepared: t.mock.fn(async () => {}),
    };
    provider = new PathsProvider(source);
    provider.scopes = [{ scopes: "*", pathSyntax: true }];
  });
  afterEach(() => {
    editor.destroy();
    source.disposables.dispose();
    lumine.project.setPaths(oldPaths);
  });
  const request = (signal) => ({
    editor,
    signal,
    bufferPosition: editor.getCursorBufferPosition(),
    scopeDescriptor: { getScopesArray: () => ["text.plain"] },
  });

  it("does not read a None document or initialize its path index", async (t) => {
    editor.setGrammar(lumine.grammars.nullGrammar);
    t.mock.method(editor, "getTextInRange");
    assert.deepEqual(await provider.getSuggestions(request()), []);
    assert.equal(editor.getTextInRange.mock.callCount(), 0);
    assert.equal(source.observeIndex.mock.callCount(), 0);
    const lazy = new LazyPathsProvider(source);
    const importProviderResult = PathsProvider;
    t.mock.method(lazy, "importProvider", async () => importProviderResult);
    assert.deepEqual(await lazy.getSuggestions(request()), []);
    assert.equal(lazy.importProvider.mock.callCount(), 0);
  });

  it("abandons an old index wait across None and resumes independently", async (t) => {
    let release;
    const mockResult = new Promise((resolve) => (release = resolve));
    source.whenPrepared.mock.mockImplementation(() => mockResult);
    const ranked = t.mock.method(provider, "suggestionsForScope");
    const scanned = t.mock.method(provider, "candidatesForScope");
    const pending = provider.getSuggestions(request());
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    source.whenPrepared.mock.mockImplementation(async () => {});
    assert.equal((await provider.getSuggestions(request())).length, 1);
    const resumed = ranked.mock.callCount();
    release();
    assert.deepEqual(await pending, []);
    assert.equal(ranked.mock.callCount(), resumed);
    assert.equal(scanned.mock.callCount(), 1);
  });

  it("does not score the index after its caller cancels", async (t) => {
    let release;
    const mockResult2 = new Promise((resolve) => (release = resolve));
    source.whenPrepared.mock.mockImplementation(() => mockResult2);
    t.mock.method(provider, "suggestionsForScope");
    const scanned = t.mock.method(provider, "candidatesForScope");
    const controller = new AbortController();
    const pending = provider.getSuggestions(request(controller.signal));
    controller.abort();
    release();
    assert.deepEqual(await pending, []);
    assert.equal(provider.suggestionsForScope.mock.callCount(), 0);
    assert.equal(scanned.mock.callCount(), 0);
  });

  it("does not revive a pre-None lazy import after the same grammar returns", async (t) => {
    const lazy = new LazyPathsProvider(source);
    let release;
    const importProviderResult2 = new Promise((resolve) => (release = resolve));
    t.mock.method(lazy, "importProvider", () => importProviderResult2);
    const pending = lazy.getSuggestions(request());
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    release(PathsProvider);
    assert.deepEqual(await pending, []);
    assert.equal(source.observeIndex.mock.callCount(), 0);
  });
});
