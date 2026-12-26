const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { relativePathContext, scopePathContext } = require("../../lib/path-context");

function countCharacterReads(text) {
  let reads = 0;
  const line = new Proxy(Object(text), {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { line, getReads: () => reads };
}

describe("path completion contexts", () => {
  it("chooses the latest complete path span on dense lines and preserves a quoted outer path", () => {
    const paths = "../old ".repeat(1024);
    assert.equal(relativePathContext(paths + "../new")?.pathPrefix, "../new");
    assert.equal(relativePathContext(paths + "../new;"), null);
    assert.equal(relativePathContext('"' + paths + "../new")?.pathPrefix, paths + "../new");
    const imports = "require('./old'); ".repeat(1024);
    const prefixes = ["require\\(['\"]", "import\\(['\"]"];
    assert.equal(scopePathContext(imports, prefixes), null);
    assert.equal(scopePathContext(imports + "import('./new", prefixes)?.pathPrefix, "./new");
  });

  it("keeps other quote characters inside a quoted path", () => {
    const pathPrefix = "../assets/owner's file ]";
    assert.equal(relativePathContext(`const file = "${pathPrefix}`)?.pathPrefix, pathPrefix);
  });

  it("does not split an active quoted path at another relative marker", () => {
    const pathPrefix = "../assets/folder ./nested/file";
    assert.equal(relativePathContext(`"${pathPrefix}`)?.pathPrefix, pathPrefix);
  });

  it("does not interpret an escaped matching quote as the end of the path", () => {
    const pathPrefix = '../assets/escaped\\"name';
    assert.equal(relativePathContext(`"${pathPrefix}`)?.pathPrefix, pathPrefix);
  });

  it("rejects nonliteral templates and strings whose value is not a path", () => {
    assert.equal(relativePathContext("`../${folder}/file"), null);
    assert.equal(relativePathContext('"some prose ../assets/file'), null);
    assert.equal(scopePathContext("\"some prose require('file", ["require\\(['\"]"]), null);
  });

  it("ignores prose apostrophes before a bare path", () => {
    for (const line of ["// don't forget ../assets/file", "// users' ../assets/file"]) {
      assert.equal(relativePathContext(line)?.pathPrefix, "../assets/file");
    }
  });

  it("closes a bracket wrapper separated from the path by whitespace", () => {
    assert.equal(relativePathContext("// [ ../assets/file]"), null);
    assert.equal(
      relativePathContext("// ( ../assets/file(final)")?.pathPrefix,
      "../assets/file(final)",
    );
  });

  it("keeps inner bracket pairs inside an open path wrapper", () => {
    assert.equal(relativePathContext("[ ./outer [./inner]")?.pathPrefix, "./outer [./inner]");
    assert.equal(relativePathContext("[ ./outer [./inner]]"), null);
    assert.equal(relativePathContext("./file]after")?.pathPrefix, "./file]after");
  });

  it("checks densely nested, closed path wrappers with a linear number of character reads", () => {
    const text = "[./x ".repeat(128) + "]".repeat(128);
    const { line, getReads } = countCharacterReads(text);

    assert.equal(relativePathContext(line), null);
    assert.ok(getReads() < 3 * text.length);
  });

  it("ignores quotes inside preceding regular expression literals", () => {
    for (const quote of ["'", '"']) {
      const line = `const pattern = /${quote}/; require(${quote}../assets/file`;
      assert.equal(relativePathContext(line)?.pathPrefix, "../assets/file");
      assert.equal(scopePathContext(line, ["require\\(['\"]"])?.pathPrefix, "../assets/file");
    }
  });

  it("keeps escaped slashes and brackets inside a preceding regex character class", () => {
    const line = String.raw`const pattern = /["'\/\]]+/; require('./file`;
    assert.equal(relativePathContext(line)?.pathPrefix, "./file");
    assert.equal(scopePathContext(line, ["require\\(['\"]"])?.pathPrefix, "./file");
  });

  it("checks many unterminated regex character classes with a linear number of character reads", () => {
    const text = "[/[".repeat(128) + " ./file";
    const { line, getReads } = countCharacterReads(text);

    assert.equal(relativePathContext(line)?.pathPrefix, "./file");
    assert.ok(getReads() < 3 * text.length);
  });

  it("rejects control characters instead of crossing line boundaries", () => {
    assert.equal(relativePathContext("../assets/file\nother"), null);
    assert.equal(relativePathContext("../assets/file\tother"), null);
  });
});
