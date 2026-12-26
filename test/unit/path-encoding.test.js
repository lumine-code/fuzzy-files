const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const vm = require("node:vm");
const { decodePathPrefix, encodePath } = require("../../lib/path-encoding");
const { relativePathContext, scopePathContext } = require("../../lib/path-context");

describe("path text encoding", () => {
  it("inserts filenames as literal JavaScript strings in each quote style", () => {
    const value = './owner\'s "quoted" `tick` ${missingPathVariable}.js';
    for (const quote of ["'", '"', "`"]) {
      const encoded = encodePath(value, { quote });
      assert.equal(vm.runInNewContext(`${quote}${encoded}${quote}`), value);
      const context = relativePathContext(quote + encoded);
      assert.notEqual(context, null);
      assert.equal(decodePathPrefix(context), value);
    }
  });

  it("finds filenames after their matching quote has already been escaped", () => {
    assert.equal(decodePathPrefix({ pathPrefix: "../owner\\'s.js", quote: "'" }), "../owner's.js");
    assert.equal(
      decodePathPrefix({ pathPrefix: '../quoted\\"name.js', quote: '"' }),
      '../quoted"name.js',
    );
    assert.equal(
      decodePathPrefix({ pathPrefix: "../tick\\`name.js", quote: "`" }),
      "../tick`name.js",
    );
  });

  it("keeps escaped template interpolation literal and rejects active interpolation", () => {
    const literal = relativePathContext("`../\\${folder}/file");
    assert.equal(decodePathPrefix(literal), "../${folder}/file");
    assert.equal(relativePathContext("`../${folder}/file"), null);
    assert.equal(relativePathContext("`../\\\\${folder}/file"), null);
  });

  it("preserves native directory boundaries when insertion retains native separators", () => {
    const value = path.join("..", "owner's directory", "file.js");
    const expected = value.split(path.sep).join("/");
    for (const quote of ["'", '"', "`"]) {
      const encoded = encodePath(value, { quote });
      assert.equal(vm.runInNewContext(`${quote}${encoded}${quote}`), value);
      assert.equal(decodePathPrefix({ pathPrefix: encoded, quote }), expected);
    }
  });

  it("uses explicit backslash syntax as directory separators on every platform", () => {
    assert.equal(decodePathPrefix({ pathPrefix: "..\\assets\\file.js" }), "../assets/file.js");
    assert.equal(decodePathPrefix({ pathPrefix: ".\\assets\\file.js" }), "./assets/file.js");
  });

  it("distinguishes POSIX filename backslashes from Windows directory separators", () => {
    const value = "../assets/a\\b.js";
    const expected = path.sep === "\\" ? "../assets/a/b.js" : value;
    assert.equal(decodePathPrefix({ pathPrefix: value }), expected);
    for (const quote of ["'", '"', "`"]) {
      assert.equal(decodePathPrefix({ pathPrefix: encodePath(value, { quote }), quote }), expected);
    }
  });

  it("preserves escaped POSIX backslashes in project-relative and absolute paths", () => {
    for (const value of ["a\\b.js", "assets/a\\b.js", "/root/assets/a\\b.js"]) {
      const expected = path.sep === "\\" ? value.replaceAll("\\", "/") : value;
      assert.equal(
        decodePathPrefix({ pathPrefix: encodePath(value, { quote: '"' }), quote: '"' }),
        expected,
      );
    }
    assert.equal(decodePathPrefix({ pathPrefix: "assets\\file.js", quote: '"' }), "assets/file.js");
  });

  it("quotes HTML attributes with entities and preserves entity-looking filenames", () => {
    const value = './owner\'s "quoted" &quot; & < >.js';
    for (const quote of ["'", '"']) {
      const encoded = encodePath(value, { quote }, "html");
      assert.equal(encoded.includes(quote), false);
      assert.ok(encoded.includes("&amp;quot;"));
      assert.equal(decodePathPrefix({ pathPrefix: encoded, quote }, "html"), value);
    }
  });

  it("decodes common HTML named and decimal or hexadecimal numeric entities", () => {
    const prefix = "../a&amp;b&quot;c&apos;d&lt;e&gt;f&#32;g&#x1f60a;.js";
    assert.equal(
      decodePathPrefix({ pathPrefix: prefix, quote: '"' }, "html"),
      "../a&b\"c'd<e>f g😊.js",
    );
  });

  it("keeps unrecognized HTML entity names literal", () => {
    const prefix = "../&QuOt;&APOS;&unknown;.js";
    assert.equal(decodePathPrefix({ pathPrefix: prefix, quote: '"' }, "html"), prefix);
  });

  it("applies HTML's legacy numeric mapping without changing literal C1 characters", () => {
    assert.equal(
      decodePathPrefix({ pathPrefix: "../&#128;&#x85;&#X9F;.js", quote: '"' }, "html"),
      "../€…Ÿ.js",
    );
    assert.equal(
      decodePathPrefix({ pathPrefix: "../\u0080&#129;&#x8D;.js", quote: '"' }, "html"),
      "../\u0080\u0081\u008d.js",
    );
  });

  it("uses HTML's replacement character for null and invalid Unicode numeric references", () => {
    for (const reference of ["&#0;", "&#xD800;", "&#xDFFF;", "&#1114112;", "&#x110000;"]) {
      assert.equal(
        decodePathPrefix({ pathPrefix: `../${reference}.js`, quote: '"' }, "html"),
        "../�.js",
      );
    }
    assert.equal(
      decodePathPrefix({ pathPrefix: "../&#x10FFFF;.js", quote: '"' }, "html"),
      "../\u{10ffff}.js",
    );
  });

  it("recognizes a later HTML path after an attribute ending with a backslash", () => {
    const line = '<img title="a\\" src="./assets/file';
    const context = scopePathContext(line, ["\\bsrc\\s*=\\s*['\"]"], {
      encoding: "html",
    });
    assert.notEqual(context, null);
    assert.equal(context.pathPrefix, "./assets/file");
    assert.equal(decodePathPrefix(context, "html"), "./assets/file");
  });
});
