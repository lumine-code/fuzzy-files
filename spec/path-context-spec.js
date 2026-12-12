const { relativePathContext, scopePathContext } = require("../lib/path-context");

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
    expect(relativePathContext(paths + "../new")?.pathPrefix).toBe("../new");
    expect(relativePathContext(paths + "../new;")).toBeNull();
    expect(relativePathContext('"' + paths + "../new")?.pathPrefix).toBe(paths + "../new");
    const imports = "require('./old'); ".repeat(1024);
    const prefixes = ["require\\(['\"]", "import\\(['\"]"];
    expect(scopePathContext(imports, prefixes)).toBeNull();
    expect(scopePathContext(imports + "import('./new", prefixes)?.pathPrefix).toBe("./new");
  });

  it("keeps other quote characters inside a quoted path", () => {
    const pathPrefix = "../assets/owner's file ]";
    expect(relativePathContext(`const file = "${pathPrefix}`)?.pathPrefix).toBe(pathPrefix);
  });

  it("does not split an active quoted path at another relative marker", () => {
    const pathPrefix = "../assets/folder ./nested/file";
    expect(relativePathContext(`"${pathPrefix}`)?.pathPrefix).toBe(pathPrefix);
  });

  it("does not interpret an escaped matching quote as the end of the path", () => {
    const pathPrefix = '../assets/escaped\\"name';
    expect(relativePathContext(`"${pathPrefix}`)?.pathPrefix).toBe(pathPrefix);
  });

  it("rejects nonliteral templates and strings whose value is not a path", () => {
    expect(relativePathContext("`../${folder}/file")).toBeNull();
    expect(relativePathContext('"some prose ../assets/file')).toBeNull();
    expect(scopePathContext("\"some prose require('file", ["require\\(['\"]"])).toBeNull();
  });

  it("ignores prose apostrophes before a bare path", () => {
    for (const line of ["// don't forget ../assets/file", "// users' ../assets/file"]) {
      expect(relativePathContext(line)?.pathPrefix).toBe("../assets/file");
    }
  });

  it("closes a bracket wrapper separated from the path by whitespace", () => {
    expect(relativePathContext("// [ ../assets/file]")).toBeNull();
    expect(relativePathContext("// ( ../assets/file(final)")?.pathPrefix).toBe(
      "../assets/file(final)",
    );
  });

  it("keeps inner bracket pairs inside an open path wrapper", () => {
    expect(relativePathContext("[ ./outer [./inner]")?.pathPrefix).toBe("./outer [./inner]");
    expect(relativePathContext("[ ./outer [./inner]]")).toBeNull();
    expect(relativePathContext("./file]after")?.pathPrefix).toBe("./file]after");
  });

  it("checks densely nested, closed path wrappers with a linear number of character reads", () => {
    const text = "[./x ".repeat(128) + "]".repeat(128);
    const { line, getReads } = countCharacterReads(text);

    expect(relativePathContext(line)).toBeNull();
    expect(getReads()).toBeLessThan(3 * text.length);
  });

  it("ignores quotes inside preceding regular expression literals", () => {
    for (const quote of ["'", '"']) {
      const line = `const pattern = /${quote}/; require(${quote}../assets/file`;
      expect(relativePathContext(line)?.pathPrefix).toBe("../assets/file");
      expect(scopePathContext(line, ["require\\(['\"]"])?.pathPrefix).toBe("../assets/file");
    }
  });

  it("keeps escaped slashes and brackets inside a preceding regex character class", () => {
    const line = String.raw`const pattern = /["'\/\]]+/; require('./file`;
    expect(relativePathContext(line)?.pathPrefix).toBe("./file");
    expect(scopePathContext(line, ["require\\(['\"]"])?.pathPrefix).toBe("./file");
  });

  it("checks many unterminated regex character classes with a linear number of character reads", () => {
    const text = "[/[".repeat(128) + " ./file";
    const { line, getReads } = countCharacterReads(text);

    expect(relativePathContext(line)?.pathPrefix).toBe("./file");
    expect(getReads()).toBeLessThan(3 * text.length);
  });

  it("rejects control characters instead of crossing line boundaries", () => {
    expect(relativePathContext("../assets/file\nother")).toBeNull();
    expect(relativePathContext("../assets/file\tother")).toBeNull();
  });
});
