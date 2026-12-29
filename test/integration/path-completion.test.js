const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("fuzzy-files", () => {
  let editor;
  let provider;
  let main;
  let projectDirectory;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    lumine.config.set("fuzzy-files.ignoredNames", ["tests"]);
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.project.setPaths([path.join(__dirname, "../../spec", "fixtures")]);

    await lumine.packages.activatePackage("language-javascript");
    const pack = await lumine.packages.activatePackage("fuzzy-files");
    main = pack.mainModule;
    editor = await lumine.workspace.open(
      path.join(__dirname, "../../spec", "fixtures", "tests", "test-file.js"),
    );
    provider = pack.mainModule.provideAutocomplete();
    projectDirectory = lumine.project.getDirectories()[0];
    // The provider takes no interest in the file index until a request lands in
    // a path scope, so a spec that asks about candidates has to wake it first.
    await pack.mainModule.refresh();
    await whenIndexed();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("fuzzy-files");
  });

  function whenIndexed() {
    if (!lumine.project.isIndexing()) return Promise.resolve();
    return new Promise((resolve) => {
      const subscription = lumine.project.observeFilePaths(({ indexing }) => {
        if (indexing) return;
        subscription.dispose();
        resolve();
      });
    });
  }

  async function suggestionsFor(text, position = [0, Infinity], scopes = null) {
    editor.setText(text);
    editor.setCursorBufferPosition(position);
    const cursor = editor.getLastCursor();
    return provider.getSuggestions({
      editor,
      bufferPosition: cursor.getBufferPosition(),
      scopeDescriptor: scopes ? { getScopesArray: () => scopes } : cursor.getScopeDescriptor(),
      prefix: cursor.getCurrentWordBufferRange
        ? editor.getTextInBufferRange(cursor.getCurrentWordBufferRange())
        : "",
    });
  }

  it("implements the Lumine autocomplete provider contract", () => {
    assert.equal(provider.scopeSelector, "*");
    assert.equal(provider.selector, undefined);
  });

  it("rejects oversized line context before reading source or consulting the index", async (t) => {
    editor.setText("x".repeat(65537) + " './somedir/");
    editor.setCursorBufferPosition([0, Infinity]);
    const originalGetTextInRange = editor.getTextInRange;
    const read = t.mock.method(editor, "getTextInRange", () => {
      throw new Error("unbounded path context");
    });
    const index = t.mock.method(main, "observeIndex");
    try {
      assert.deepEqual(
        await provider.getSuggestions({
          editor,
          bufferPosition: editor.getCursorBufferPosition(),
          scopeDescriptor: { getScopesArray: () => ["source.js"] },
          prefix: "",
        }),
        [],
      );
      assert.equal(read.mock.callCount(), 0);
      assert.equal(index.mock.callCount(), 0);
    } finally {
      read.mock.mockImplementation(originalGetTextInRange);
    }
  });

  it("reads complete context only once across matching scopes and honors its configured budget", async (t) => {
    editor.setText("const item = require('./somedir/");
    editor.setCursorBufferPosition([0, Infinity]);
    const request = {
      editor,
      bufferPosition: editor.getCursorBufferPosition(),
      scopeDescriptor: { getScopesArray: () => ["source.js"] },
      prefix: "",
    };
    const read = t.mock.method(editor, "getTextInRange");
    await provider.getSuggestions(request);
    assert.equal(read.mock.callCount(), 1);
    read.mock.resetCalls();
    lumine.config.set("fuzzy-files.pathCompletion.maximumContextLength", 10);
    assert.deepEqual(await provider.getSuggestions(request), []);
    assert.equal(read.mock.callCount(), 0);
  });

  it("reads the same filtered project files as the finder", () => {
    const files = lumine.project.getFilePathsForRoot(projectDirectory);
    assert.equal(
      files.some((filePath) => filePath.endsWith(path.join("somedir", "testfile.js"))),
      true,
    );
    // The index holds everything core policy allows, including the `tests`
    // directory this package excludes from both the finder and suggestions.
    assert.equal(
      files.some((filePath) => filePath.includes(`${path.sep}tests${path.sep}`)),
      true,
    );
    assert.equal(lumine.project.isIndexing(), false);
  });

  it("suggests every matching file type in an import context", async () => {
    const suggestions = await suggestionsFor("require('test");
    assert.deepEqual(
      suggestions.map(({ displayText }) => displayText),
      [
        "somedir/testfile.js",
        "somedir/testdir/uninteresting.css",
        "somedir/testdir/nested-test-file.js",
      ],
    );
  });

  it("inserts relative paths without JavaScript extensions", async () => {
    const suggestions = await suggestionsFor("require('testfile");
    assert.equal(suggestions[0].text, "../somedir/testfile");
    assert.equal(suggestions[0].replacementPrefix, "testfile");
  });

  it("narrows suggestions inside an explicitly typed directory", async () => {
    const suggestions = await suggestionsFor("require('../somedir/test");
    assert.ok(suggestions.map(({ displayText }) => displayText).includes("testfile.js"));
    assert.equal(
      suggestions.every(({ text }) => text.startsWith("../somedir/")),
      true,
    );
  });

  it("excludes its own ignored names from suggestions", async () => {
    const suggestions = await suggestionsFor("require('test");
    // The fixture lives under `tests/`, which `ignoredNames` names — the file
    // is in the index but must not be offered.
    assert.equal(
      suggestions.every(({ displayText }) => !displayText.includes("tests/")),
      true,
    );
  });

  it("rebuilds the shared file list when ignored names change", async (t) => {
    t.mock.method(lumine.project, "refreshFilePaths");
    lumine.config.set("fuzzy-files.ignoredNames", []);

    const suggestions = await suggestionsFor("require('test");
    assert.ok(suggestions.map(({ displayText }) => displayText).includes("tests/test-file.js"));
    assert.equal(lumine.project.refreshFilePaths.mock.callCount(), 0);
  });

  describe("the path-syntax trigger", () => {
    // `./` and `../` are a path in any language, so they trigger everywhere
    // rather than only inside a language's import statement.
    it("completes a relative path written in a comment", async () => {
      const suggestions = await suggestionsFor("// see ../somedir/testf");
      assert.ok(suggestions.map(({ text }) => text).includes("../somedir/testfile.js"));
    });

    it("keeps the extension a language scope would have stripped", async () => {
      // The JavaScript scope's replaceOnInsert drops `.js` because an import
      // does not want it; prose does.
      const inComment = await suggestionsFor("// ../somedir/testf");
      const inImport = await suggestionsFor("require('../somedir/testf");
      assert.equal(inComment[0].text, "../somedir/testfile.js");
      assert.equal(inImport[0].text, "../somedir/testfile");
    });

    it("does not offer a file twice when a language scope also matches", async () => {
      const suggestions = await suggestionsFor("require('../somedir/testf");
      const texts = suggestions.map(({ text }) => text);
      // `require('../` satisfies both the JavaScript scope and the generic
      // trigger, and the results are flattened together.
      assert.equal(new Set(texts).size, texts.length);
    });

    it("takes the last path on the line, not the first", async () => {
      // An earlier path must not extend the replacement range of the active one.
      const suggestions = await suggestionsFor("// ./a.js and ../somedir/testf");
      assert.ok(suggestions.map(({ text }) => text).includes("../somedir/testfile.js"));
    });

    it("completes quoted paths containing spaces and closing brackets", async () => {
      const prefix = "../somedir/spaced dir [draft]/report ] f";
      for (const quote of ["'", '"', "`"]) {
        const suggestions = await suggestionsFor(`// ${quote}${prefix}`);
        assert.ok(
          suggestions
            .map(({ text }) => text)
            .includes("../somedir/spaced dir [draft]/report ] final.js"),
        );
        assert.equal(
          suggestions.every(({ replacementPrefix }) => replacementPrefix === prefix),
          true,
        );
      }
    });

    it("keeps language insertion rules for paths containing spaces and brackets", async () => {
      const prefix = "../somedir/spaced dir [draft]/report ] f";
      const suggestions = await suggestionsFor(`require('${prefix}`);
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../somedir/spaced dir [draft]/report ] final"],
      );
      assert.equal(suggestions[0].replacementPrefix, prefix);
    });

    it("completes at a caret before an existing closing quote", async () => {
      const prefix = "../somedir/spaced dir [draft]/report ] f";
      const line = `const file = "${prefix}";`;
      const suggestions = await suggestionsFor(line, [0, line.length - 2]);
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../somedir/spaced dir [draft]/report ] final.js"],
      );
      assert.equal(suggestions[0].replacementPrefix, prefix);
    });

    it("completes a bare filename containing a closing bracket", async () => {
      const suggestions = await suggestionsFor("// ../somedir/closing]");
      assert.ok(suggestions.map(({ text }) => text).includes("../somedir/closing].js"));
      assert.equal(suggestions[0].replacementPrefix, "../somedir/closing]");
    });

    it("keeps balanced brackets inside bare filenames", async () => {
      const suggestions = await suggestionsFor("// ../somedir/balanced[final]");
      assert.ok(suggestions.map(({ text }) => text).includes("../somedir/balanced[final].js"));
    });

    it("completes bare paths with spaces only as literal filename prefixes", async () => {
      const suggestions = await suggestionsFor("// ../somedir/spaced dir [draft]/report ] f");
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../somedir/spaced dir [draft]/report ] final.js"],
      );
      assert.deepEqual(await suggestionsFor("// ../somedir/spaced dir [draft]/r ] f"), []);
      assert.deepEqual(await suggestionsFor("// ../somedir/testfile.js and more text"), []);
    });

    it("stays inside the explicitly typed directory even when its name contains spaces", async () => {
      const suggestions = await suggestionsFor("// '../somedir/spaced dir [draft]/");
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../somedir/spaced dir [draft]/report ] final.js"],
      );
    });

    it("stops after a matching surrounding bracket closes the bare path", async () => {
      for (const [open, close] of [
        ["(", ")"],
        ["[", "]"],
        ["{", "}"],
        ["<", ">"],
      ]) {
        assert.deepEqual(await suggestionsFor(`// ${open}../somedir/testf${close}`), []);
      }
    });

    it("stops after a quote or statement closes the path", async () => {
      for (const line of [
        "// '../somedir/testf'",
        '// "../somedir/testf"',
        "// `../somedir/testf`",
        "// ../somedir/testf;",
        "require('../somedir/testf')",
        "require('../somedir/testf');",
      ]) {
        assert.deepEqual(await suggestionsFor(line), []);
      }
    });

    it("takes the latest open path after a closed quoted path", async () => {
      const prefix = "../somedir/spaced dir [draft]/report ] f";
      const suggestions = await suggestionsFor(`// '../somedir/closing].js' and '${prefix}`);
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../somedir/spaced dir [draft]/report ] final.js"],
      );
      assert.equal(suggestions[0].replacementPrefix, prefix);
    });

    it("uses the generic extension policy after a closed import", async () => {
      const suggestions = await suggestionsFor("require('../somedir/closing]'); ../somedir/testf");
      assert.equal(suggestions[0].text, "../somedir/testfile.js");
      assert.equal(
        suggestions.every(({ text }) => text.endsWith(".js")),
        true,
      );
      assert.equal(suggestions[0].replacementPrefix, "../somedir/testf");
    });

    it("takes the latest open import on a line", async () => {
      for (const line of [
        "require('closing]'); require('../somedir/testf",
        "import old from '../somedir/closing]'; require('../somedir/testf",
      ]) {
        const suggestions = await suggestionsFor(line);
        assert.equal(suggestions[0].text, "../somedir/testfile");
        assert.equal(
          suggestions.every(({ text }) => !text.endsWith(".js")),
          true,
        );
        assert.equal(suggestions[0].replacementPrefix, "../somedir/testf");
      }
    });

    it("recognizes parent-directory backslashes and normalizes the inserted path", async () => {
      const prefix = "..\\somedir\\testf";
      const suggestions = await suggestionsFor(`// ${prefix}`);
      assert.equal(suggestions[0].text, "../somedir/testfile.js");
      assert.equal(
        suggestions.every(({ text }) => text.startsWith("../somedir/")),
        true,
      );
      assert.equal(suggestions[0].replacementPrefix, prefix);
    });

    it("recognizes current-directory backslashes on every platform", async () => {
      editor = await lumine.workspace.open(
        path.join(__dirname, "../../spec", "fixtures", "somedir", "testfile.js"),
      );
      const suggestions = await suggestionsFor("// .\\testf");
      assert.equal(suggestions[0].text, "./testfile.js");
      assert.equal(
        suggestions.every(({ text }) => text.startsWith("./")),
        true,
      );
      assert.equal(suggestions[0].replacementPrefix, ".\\testf");
    });

    it("matches backslash import queries when inserted slashes are not normalized", async () => {
      lumine.config.set("fuzzy-files.pathCompletion.normalizeSlashes", false);
      const prefix = "somedir\\test";
      const suggestions = await suggestionsFor(`require('${prefix}`);
      assert.equal(suggestions[0].displayText, path.join("somedir", "testfile.js"));
      assert.equal(
        suggestions[0].text,
        path.join("..", "somedir", "testfile").replaceAll("\\", "\\\\"),
      );
      assert.equal(suggestions[0].replacementPrefix, prefix);
    });

    it("offers nothing once the path leaves the project root", async () => {
      const suggestions = await suggestionsFor("// ../../../../../");
      assert.deepEqual(suggestions, []);
    });

    it("allows child directories whose names begin with two dots", async (t) => {
      const filePath = path.join(projectDirectory.getPath(), "..assets", "asset.js");
      const getFilePathsResult = [filePath];
      t.mock.method(lumine.project, "getFilePaths", () => getFilePathsResult);
      main.rebuildItems();
      const suggestions = await suggestionsFor("// ../..assets/as");
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../..assets/asset.js"],
      );
    });

    it("stays quiet on text that merely contains a dot or an at-sign", async () => {
      assert.deepEqual(await suggestionsFor("// version 3.5 released"), []);
      assert.deepEqual(await suggestionsFor("// mail someone@example.com"), []);
      assert.deepEqual(await suggestionsFor(" * @param {String} value"), []);
    });

    it("outranks a language server's completions", () => {
      // Providers are ordered by suggestionPriority, and the tiebreak is scope
      // specificity — which a `*` selector always loses. At an equal priority a
      // language server's whole identifier list would therefore be concatenated
      // ahead of the paths and bury them, which is why this sits above the 2 an
      // LSP provider reports. Safe because this provider answers with nothing
      // at all unless a path prefix matched.
      assert.ok(provider.suggestionPriority > 2);
    });
  });

  describe("built-in scope syntax", () => {
    beforeEach((t) => {
      const rootPath = projectDirectory.getPath();
      const getFilePathsResult2 = [
        path.join(rootPath, "somedir", "matching.js"),
        path.join(rootPath, "somedir", "style.css"),
        path.join(rootPath, "somedir", "image.png"),
        path.join(rootPath, "somedir", "header.hpp"),
      ];
      t.mock.method(lumine.project, "getFilePaths", () => getFilePathsResult2);
      main.rebuildItems();
    });

    it("accepts whitespace around require and dynamic import parentheses", async () => {
      for (const line of ["require ( 'matching", "import ( 'matching"]) {
        const suggestions = await suggestionsFor(line);
        assert.deepEqual(
          suggestions.map(({ text }) => text),
          ["../somedir/matching"],
        );
        assert.equal(suggestions[0].replacementPrefix, "matching");
      }
    });

    it("uses a window media URL only for the thumbnail and inserts the relative path", async () => {
      lumine.config.set("fuzzy-files.pathCompletion.enableHtmlSupport", true);
      lumine.config.set("fuzzy-files.pathCompletion.imagePreview", true);
      const [suggestion] = await suggestionsFor(
        '<img src="image',
        [0, Infinity],
        ["text.html.basic"],
      );
      assert.equal(suggestion.text, "../somedir/image.png");
      const template = document.createElement("template");
      template.innerHTML = suggestion.iconHTML;
      assert.equal(
        template.content.querySelector("img").getAttribute("src"),
        lumine.application.getMediaURL(projectDirectory.resolve("somedir/image.png")),
      );
    });

    it("accepts whitespace around HTML path attribute assignments", async () => {
      lumine.config.set("fuzzy-files.pathCompletion.enableHtmlSupport", true);
      for (const line of ['<img src = "matching', "<a href = 'matching"]) {
        const suggestions = await suggestionsFor(line, [0, Infinity], ["text.html.basic"]);
        assert.deepEqual(
          suggestions.map(({ text }) => text),
          ["../somedir/matching.js"],
        );
        assert.equal(suggestions[0].replacementPrefix, "matching");
      }
    });

    it("does not treat an HTML element name as a file path", async () => {
      lumine.config.set("fuzzy-files.pathCompletion.enableHtmlSupport", true);
      const suggestions = await suggestionsFor(
        '<input name = "matching',
        [0, Infinity],
        ["text.html.basic"],
      );
      assert.deepEqual(suggestions, []);
    });

    it("accepts whitespace before a quoted CSS URL and keeps its image extension", async () => {
      editor = await lumine.workspace.open(
        path.join(__dirname, "../../spec", "fixtures", "somedir", "testfile.js"),
      );
      const suggestions = await suggestionsFor(
        "background: url( './im",
        [0, Infinity],
        ["source.css"],
      );
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["./image.png"],
      );
      assert.equal(suggestions[0].replacementPrefix, "./im");
    });

    it("completes angle-bracket includes only while the include remains open", async () => {
      const suggestions = await suggestionsFor("#include <header", [0, Infinity], ["source.cpp"]);
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["../somedir/header.hpp"],
      );
      assert.equal(suggestions[0].replacementPrefix, "header");
      assert.deepEqual(
        await suggestionsFor("#include <header>", [0, Infinity], ["source.cpp"]),
        [],
      );
    });
  });

  describe("custom scope boundaries", () => {
    beforeEach(() => {
      lumine.config.set("fuzzy-files.pathCompletion.ignoreBuiltinScopes", true);
      lumine.config.set("fuzzy-files.pathCompletion.scopes", [
        {
          scopes: ["source.js"],
          prefixes: ["asset\\(['\"]"],
          relative: true,
          projectRelativePath: true,
          replaceOnInsert: [["\\.js$", ".asset"]],
        },
      ]);
    });

    it("validates the latest suffix without losing custom insertion settings", async () => {
      const suggestions = await suggestionsFor("asset('closing]'); asset('balanced[fi");
      assert.deepEqual(
        suggestions.map(({ text }) => text),
        ["somedir/balanced[final].asset"],
      );
      assert.equal(suggestions[0].replacementPrefix, "balanced[fi");
    });

    it("rejects a closed custom scope", async () => {
      assert.deepEqual(await suggestionsFor("asset('balanced[fi')"), []);
    });
  });
});
