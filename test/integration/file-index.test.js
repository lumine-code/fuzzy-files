const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const childProcess = require("node:child_process");
const FileIndex = require("../../lib/file-index");

describe("file metadata worker", () => {
  let index;
  const root = path.resolve("/worker-fixture");
  const file = (name) => path.join(root, name);
  afterEach(async () => {
    await index?.close();
  });
  function create(patterns = []) {
    const matcher = lumine.project.compileIgnoredNames(patterns, { useCoreIgnoredNames: false });
    index = new FileIndex({
      roots: [{ path: root, paths: [root] }],
      rules: matcher.rules,
      caseInsensitive: matcher.caseInsensitive,
    });
    return matcher;
  }

  function holdFirstPage(t) {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const request = index.request.bind(index);
    let holding = false;
    const spy = t.mock.method(index, "request", async (type, data) => {
      const result = await request(type, data);
      if (type === "page" && !holding) {
        holding = true;
        entered.resolve();
        await released.promise;
      }
      return result;
    });
    return { entered: entered.promise, release: released.resolve, spy };
  }

  it("does not reuse a snapshot from a replaced metadata worker", async () => {
    create();
    await index.apply([file("old.js")], []);
    const previous = await index.snapshot(null);
    await index.close();
    create();
    await index.apply([file("new.js")], []);
    assert.equal(index.revision, previous.revision);
    assert.deepEqual(
      (await index.snapshot(null, previous)).items.map((item) => item.nPath),
      ["new.js"],
    );
  });

  for (const expandedCandidate of [false, true]) {
    it(`keeps relative paths intact when case folding expands a root (expanded candidate=${expandedCandidate})`, async () => {
      const project = path.resolve("/İ-project");
      const observed = expandedCandidate ? path.resolve("/i\u0307-project") : project;
      index = new FileIndex({
        roots: [{ path: project, paths: [project] }],
        rules: [],
        caseInsensitive: true,
      });
      const names = ["alpha.js", path.join("dir", "beta.js")];
      await index.apply(
        names.map((name) => path.join(observed, name)),
        [],
      );
      const snapshot = await index.snapshot(null);
      assert.deepEqual(
        snapshot.items.map((item) => item.fPath),
        names,
      );
      assert.deepEqual(
        snapshot.items.map((item) => item.aPath),
        names.map((name) => path.join(project, name)),
      );
    });
  }

  it("lets repeated close calls await the same process termination", async () => {
    create();
    const first = index.close();
    const second = index.close();
    assert.equal(second, first);
    await second;
    assert.equal(index.worker.exitCode !== null || index.worker.signalCode !== null, true);
  });

  it("rejects current and queued work when a live worker loses its IPC channel", async (t) => {
    const originalFork = childProcess.fork;
    const fork = t.mock.method(childProcess, "fork", () =>
      childProcess.spawn(
        process.execPath,
        [
          "-e",
          `process.on("message", ({ id, type }) => {
            if (type === "init") {
              process.send({ id });
              return;
            }
            process.on("SIGTERM", () => {});
            setTimeout(() => process.exit(0), 15_000);
            process.disconnect();
          });`,
        ],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          windowsHide: true,
        },
      ),
    );
    create();
    const previous = index;
    const worker = previous.worker;
    const kill = t.mock.method(worker, "kill");
    const inFlight = previous.snapshot(null);
    const shared = previous.snapshot(null);
    const queued = previous.apply([file("queued.js")], []);
    await Promise.all([
      assert.rejects(inFlight, { message: /worker disconnected/ }),
      assert.rejects(shared, { message: /worker disconnected/ }),
      assert.rejects(queued, { message: /worker disconnected/ }),
    ]);
    assert.equal(previous.pending.size, 0);
    const retirement = previous.close();
    assert.equal(previous.close(), retirement);
    await retirement;
    assert.deepEqual(globalThis.callArgs(kill), [["SIGKILL"]]);
    assert.equal(worker.exitCode !== null || worker.signalCode !== null, true);

    fork.mock.mockImplementation(originalFork);
    create();
    worker.emit("message", { id: 2, result: { count: 100 } });
    worker.emit("error", new Error("late error from the old transport"));
    await index.apply([file("replacement.js")], []);
    assert.deepEqual(
      (await index.snapshot(null)).items.map((item) => item.nPath),
      ["replacement.js"],
    );
  });

  it("keeps transport and explicit shutdown errors separate when killing the worker fails", async (t) => {
    create();
    const failed = index;
    const worker = failed.worker;
    const transportError = new Error("The metadata transport failed");
    const killError = new Error("Could not stop the metadata worker");
    const kill = t.mock.method(worker, "kill", () => {
      throw killError;
    });

    try {
      await failed.tail;
      const request = failed.request("snapshot", { referencePath: null });
      const outcome = request.catch((error) => error);
      worker.emit("error", transportError);
      assert.equal(await outcome, transportError);

      // The event listener has no awaiting caller during this turn.
      await new Promise((resolve) => setImmediate(resolve));
      const retirement = failed.close();
      assert.equal(failed.close(), retirement);
      assert.equal(await retirement.catch((error) => error), killError);
    } finally {
      index = null;
      kill.mock.restore();
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = new Promise((resolve) => worker.once("exit", resolve));
        worker.kill("SIGKILL");
        await exited;
      }
    }
  });

  it("rejects queued cached snapshots after the helper closes", async () => {
    create();
    await index.apply([file("a.js")], []);
    const snapshot = await index.snapshot(null);
    const pending = index.snapshot(null, snapshot);
    const rejection = assert.rejects(pending);
    await index.close();
    await rejection;
    await assert.rejects(index.snapshot(null, snapshot));
    await assert.rejects(index.apply([], []));
  });

  it("retains immutable snapshots and processes removals, reinsertion and slot reuse", async () => {
    create();
    await index.apply([file("c.js"), file("a.js"), file("b.js")], []);
    const first = await index.snapshot(file("current.js"));
    assert.deepEqual(
      first.items.map((item) => item.nPath),
      ["a.js", "b.js", "c.js"],
    );
    assert.equal(await index.snapshot(file("other.js"), first), first);
    const unchanged = first.items[2];
    await index.apply([file("d.js")], [file("b.js")]);
    const second = await index.snapshot(file("current.js"), first);
    assert.deepEqual(
      second.items.map((item) => item.nPath),
      ["a.js", "c.js", "d.js"],
    );
    assert.equal(second.items[1], unchanged);
    assert.deepEqual(
      first.items.map((item) => item.nPath),
      ["a.js", "b.js", "c.js"],
    );
    assert.equal(index.slots.length, 3);
    await index.apply([file("b.js")], [file("d.js")]);
    assert.deepEqual(
      (await index.snapshot(null, second)).items.map((item) => item.nPath),
      ["a.js", "b.js", "c.js"],
    );
  });

  it("matches core ignored-name semantics across serialized regex rules", async () => {
    const patterns = [
      "cache",
      "*.log",
      "a/**/b",
      "/root-only",
      "[ab].txt",
      "!literal",
      "brace{one,two}.js",
      "file?.js",
    ];
    const matcher = create(patterns);
    const names = [
      "cache/a.js",
      "nested/cache/b.js",
      "x.log",
      "a/deep/b/file.js",
      "root-only/x",
      "nested/root-only/x",
      "a.txt",
      "c.txt",
      "!literal",
      "braceone.js",
      "file1.js",
      "file12.js",
      ".hidden/kept.js",
      "bracetwo.js",
      "nested/UPPER.LOG",
      "bracket[.js",
    ];
    await index.apply(names.map(file), []);
    assert.deepEqual(
      [...index.items.keys()].sort(),
      names
        .filter((name) => !matcher.matches(name))
        .map(file)
        .sort(),
    );
  });

  it("keeps only live additions across bursts between snapshots", async () => {
    create();
    const old = file("retired.js"),
      stable = file("stable.js");
    await index.apply([old, stable], []);
    const previous = await index.snapshot(null);
    assert.equal(await index.tail, undefined);
    await index.apply([], [old]);
    for (let i = 0; i < 4; i++) {
      const batch = Array.from({ length: 2100 }, (_, j) => file(`branch-${i}/${j}.js`));
      await index.apply(batch, []);
      await index.apply([], batch);
    }
    await index.apply([old], []);
    const current = await index.snapshot(null, previous);
    assert.deepEqual(
      current.items.map((item) => item.aPath),
      [old, stable],
    );
    assert.equal(current.items[1], previous.items[1]);
    assert.equal(index.slots.length, 2101);
  });

  it("preserves normalized display paths and keys for alternate source spellings", async () => {
    create();
    const key = root + path.sep + "nested" + path.sep + ".." + path.sep + "file.js";
    await index.apply([key], []);
    const item = index.items.get(key);
    assert.equal(item.aPath, file("file.js"));
    assert.equal(item.fPath, "file.js");
    assert.equal(item.nPath, "file.js");
    await index.apply([], [key]);
    assert.equal(index.items.size, 0);
  });

  it("applies every removal before additions even when a delta spans batches", async () => {
    create();
    const paths = Array.from({ length: 2050 }, (_, i) => file(`file-${i}.js`));
    await index.apply(paths, []);
    await index.apply([paths.at(-1)], paths);
    assert.deepEqual(
      (await index.snapshot(null)).items.map((item) => item.aPath),
      [paths.at(-1)],
    );
  });

  it("cancels one snapshot without poisoning later updates and terminates pending work", async () => {
    create();
    await index.apply([file("a.js")], []);
    const controller = new AbortController();
    // DialogSource uses string reasons, not just the default DOMException.
    controller.abort("closed");
    await assert.rejects(index.snapshot(null, null, controller.signal));
    await index.apply([file("b.js")], []);
    assert.equal((await index.snapshot(null)).items.length, 2);
    const pending = index.snapshot(file("sub/current.js"));
    const rejected = assert.rejects(pending);
    await index.close();
    await rejected;
    assert.equal(index.pending.size, 0);
  });

  it("releases a cancelled finder while another finder receives the shared pages", async (t) => {
    create();
    const paths = Array.from({ length: 8194 }, (_, i) => file(`file-${i}.js`));
    await index.apply(paths, []);
    const { entered, release, spy } = holdFirstPage(t);
    const controller = new AbortController();
    const first = index.snapshot(file("first.js"), null, controller.signal).catch((error) => error);
    const second = index.snapshot(file("second.js"));
    try {
      await entered;
      controller.abort("first finder closed");
      const failure = await Promise.race([first, new Promise((resolve) => setImmediate(resolve))]);
      assert.equal(failure?.name, "AbortError");
      assert.equal(failure?.cause, "first finder closed");
    } finally {
      release();
    }
    const snapshot = await second;
    assert.deepEqual(
      snapshot.items.map(({ aPath }) => aPath),
      paths.sort(),
    );
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.bySlot), true);
    assert.equal(await index.snapshot(file("third.js")), snapshot);
    assert.equal(globalThis.callArgs(spy).filter(([type]) => type === "page").length, 2);
  });

  it("stops requesting pages when the last finder cancels", async (t) => {
    create();
    const paths = Array.from({ length: 8194 }, (_, i) => file(`file-${i}.js`));
    await index.apply(paths, []);
    const { entered, release, spy } = holdFirstPage(t);
    const first = new AbortController();
    const second = new AbortController();
    const outcomes = Promise.allSettled([
      index.snapshot(file("first.js"), null, first.signal),
      index.snapshot(file("second.js"), null, second.signal),
    ]);
    try {
      await entered;
      first.abort();
      second.abort();
      const cancelled = await Promise.race([
        outcomes,
        new Promise((resolve) => setImmediate(resolve)),
      ]);
      assert.deepEqual(
        cancelled?.map(({ reason }) => reason?.name),
        ["AbortError", "AbortError"],
      );
    } finally {
      release();
    }
    await index.tail;
    assert.equal(globalThis.callArgs(spy).filter(([type]) => type === "page").length, 1);
    assert.equal((await index.snapshot(file("third.js"))).items.length, 8194);
  });

  it("keeps a snapshot queued after an update separate from the pending older revision", async (t) => {
    create();
    await index.apply([file("a.js")], []);
    const { entered, release } = holdFirstPage(t);
    const first = index.snapshot(file("first.js"));
    await entered;
    const update = index.apply([file("b.js")], [file("a.js")]);
    const second = index.snapshot(file("second.js"));
    release();

    await update;
    const old = await first;
    const current = await second;
    assert.deepEqual(
      old.items.map(({ nPath }) => nPath),
      ["a.js"],
    );
    assert.deepEqual(
      current.items.map(({ nPath }) => nPath),
      ["b.js"],
    );
    assert.equal(current.revision, old.revision + 1);
  });
});
