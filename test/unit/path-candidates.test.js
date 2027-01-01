const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { rankPaths } = require("../../lib/path-candidates");

// Independent, full ranking for comparison. No directory prefix shortcuts,
// early elimination or limit until the order is known.
function expected(
  items,
  { rootPath, currentDirectory, requestedDirectory, directoryGiven, query, literal },
  platform,
) {
  function outside(relative) {
    return (
      platform.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + platform.sep)
    );
  }
  const matches = [];
  for (const { aPath: filePath } of items) {
    const projectRelativePath = platform.relative(rootPath, filePath);
    const displayPath = directoryGiven
      ? platform.relative(requestedDirectory, filePath)
      : projectRelativePath;
    if (outside(projectRelativePath) || outside(displayPath)) continue;
    const candidate = displayPath.replaceAll(platform.sep, "/").toLowerCase();
    let rank = 0;
    if (literal) {
      if (!candidate.startsWith(query)) continue;
      rank = 1000 - displayPath.length / 1000;
    } else if (query) {
      const offset = candidate.indexOf(query);
      if (offset !== -1) rank = 1000 - offset - candidate.length / 1000;
      else {
        let start = 0,
          skips = 0,
          match = true;
        for (const letter of query) {
          const index = candidate.indexOf(letter, start);
          if (index < 0) {
            match = false;
            break;
          }
          skips += index - start;
          start = index + 1;
        }
        if (!match) continue;
        rank = 100 - skips - candidate.length / 1000;
      }
    }
    const relativePath = platform.relative(currentDirectory, filePath);
    matches.push({
      filePath,
      projectRelativePath,
      relativePath,
      displayPath,
      rank,
      distance: relativePath.split(platform.sep).length,
    });
  }
  matches.sort((a, b) => b.rank - a.rank || a.distance - b.distance);
  return matches.slice(0, 10);
}

describe("path completion ranking", () => {
  for (const [name, platform, roots] of [
    [
      "Windows",
      path.win32,
      [
        "C:\\",
        "D:\\work",
        "C:\\work",
        "C:\\work2",
        "C:\\WORK",
        "C:\\work\\src",
        "\\\\server\\share\\app",
        "\\\\server\\share\\app2",
      ],
    ],
    ["POSIX", path.posix, ["/", "/work", "/work2", "/WORK", "/work/src", "/other"]],
  ]) {
    it("agrees with full " + name + " ranking across roots, Unicode case folds and ties", () => {
      let seed = 1824;
      function choose(values) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return values[(seed >>> 5) % values.length];
      }
      const parts = [
        "file",
        "FiLe",
        "xyz",
        "src",
        "SRC",
        "İ",
        "a 🧾",
        "..",
        ".",
        "x y",
        "x",
        "xx",
        "żółć",
      ];
      if (name === "POSIX") parts.push("back\\slash");
      const items = Array.from({ length: 450 }, () => ({
        aPath: platform.resolve(
          choose(roots),
          choose(parts),
          choose(parts),
          choose(parts),
          choose(parts) + ".js",
        ),
      }));
      for (const rootPath of roots) {
        const currentDirectory = platform.resolve(rootPath, "src");
        for (const requestedDirectory of [
          rootPath,
          currentDirectory,
          platform.join(rootPath, "İ"),
        ]) {
          for (const [query, literal = false] of [
            [""],
            ["j"],
            ["fl"],
            ["src/"],
            ["i"],
            ["ż"],
            ["x y", true],
            ["a 🧾", true],
            ["🧾s"],
          ]) {
            const options = {
              rootPath,
              currentDirectory,
              requestedDirectory,
              directoryGiven: rootPath !== requestedDirectory,
              query,
              literal,
            };
            assert.deepEqual(
              rankPaths(items, options, platform),
              expected(items, options, platform),
            );
          }
        }
      }
    });

    it(
      "keeps the first ten equal matches without recomputing relative paths for every candidate on " +
        name,
      (t) => {
        const rootPath = roots[0];
        const currentDirectory = platform.join(rootPath, "src");
        const options = {
          rootPath,
          currentDirectory,
          requestedDirectory: currentDirectory,
          directoryGiven: true,
          query: "test",
          literal: false,
        };
        const items = Array.from({ length: 1000 }, (_, i) => ({
          aPath: platform.join(currentDirectory, "test-" + (9999 - i) + ".txt"),
        }));
        const relative = t.mock.fn(platform.relative);
        assert.deepEqual(
          rankPaths(items, options, { ...platform, relative }),
          expected(items, options, platform),
        );
        assert.equal(relative.mock.callCount(), 0);
      },
    );
  }
});

describe("path completion between edits", () => {
  const { createPathSearch } = require("../../lib/path-candidates");
  const opts = {
    rootPath: path.resolve("/work"),
    currentDirectory: path.resolve("/work"),
    requestedDirectory: path.resolve("/work"),
    directoryGiven: false,
    literal: false,
  };
  const items = Array.from({ length: 200 }, (_, i) => ({
    aPath: path.join(opts.rootPath, "scope-" + (100 + i) + ".js"),
  }));
  items.push(
    { aPath: path.join(opts.rootPath, "scope-zebra.js") },
    { aPath: path.join(opts.rootPath, "assets", "scope-ź.js") },
  );

  it("retains matches beyond the visible rows and falls back on a context change", () => {
    const search = createPathSearch();
    const prefix = { ...opts, query: "scop" };
    const lead = search(items, prefix);
    assert.equal(lead.length, 10);
    assert(!lead.some((candidate) => candidate.filePath.endsWith("scope-zebra.js")));
    for (const query of ["scope", "scope-", "scope-ze", "scope-zebra", "scope-zebra-x"]) {
      const params = { ...opts, query };
      const unseen = {
        [Symbol.iterator]() {
          throw new Error("walked the entire corpus again");
        },
      };
      assert.deepEqual(search(unseen, params), expected(items, params, path));
    }
    const changed = [
      { ...opts, query: "scope-z" },
      { ...opts, query: "scope-ź" },
      {
        ...opts,
        query: "scope-ź",
        directoryGiven: true,
        requestedDirectory: path.join(opts.rootPath, "assets"),
      },
      { ...opts, query: "scope-ź", literal: true, rootPath: path.join(opts.rootPath, "assets") },
      { ...opts, query: "s" },
      { ...opts, query: "scope", currentDirectory: path.join(opts.rootPath, "assets") },
      { ...opts, query: "" },
    ];
    for (const params of changed)
      assert.deepEqual(search(items, params), expected(items, params, path));
  });

  it("drops an incomplete set instead of hiding a distant match", () => {
    const search = createPathSearch();
    const files = Array.from({ length: 12000 }, (_, i) => ({
      aPath: path.join(opts.rootPath, "report-" + i + ".js"),
    }));
    const last = path.join(opts.rootPath, "report-special.js");
    files.push({ aPath: last });
    search(files, { ...opts, query: "report" });
    const result = search(files, { ...opts, query: "report-spe" });
    assert.equal(result.length, 1);
    assert.equal(result[0].filePath, last);
  });

  for (const [platform, root] of [
    [path.win32, "C:\\project"],
    [path.posix, "/workspace"],
  ]) {
    it(
      "agrees with fresh scans for successive " +
        (platform.sep === "\\" ? "Windows" : "POSIX") +
        " path prefixes",
      () => {
        const files = [
          "one/demo.js",
          "one/src/library.js",
          "one/src/plugin/js.js",
          "TWO/lib/δ.js",
          "Js/ALPHA",
          "mods/İ-ß",
          "one/𝄞.txt",
          "src\\plus",
          "notes/A B.md",
          "notes/A file",
          "a file",
          "A B.md",
          "x/y/a b.md",
        ].map((file) => ({ aPath: platform.resolve(root, file) }));
        const search = createPathSearch(platform);
        const base = {
          rootPath: root,
          currentDirectory: root,
          requestedDirectory: root,
          directoryGiven: false,
        };
        for (const query of [
          "",
          "o",
          "on",
          "one/",
          "one/src",
          "one/src/",
          "one/src/l",
          "one",
          "one\\",
          "one\\s",
          "one/𝄞",
          "𝄞",
          "i",
          "i̇",
          "i̇-",
          "i̇-ß",
          "a",
          "a ",
          "a b",
          "a b.",
          "js",
          "js/",
          "js/a",
          "x/",
          "x/y/a b",
          "x/y/a b.",
        ]) {
          for (const literal of /\s/.test(query) ? [true, false] : [false]) {
            const params = { ...base, literal, query };
            assert.deepEqual(search(files, params), expected(files, params, platform));
          }
        }
      },
    );
  }
});
