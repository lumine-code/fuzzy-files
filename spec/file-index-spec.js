const path = require("node:path");
const childProcess = require("node:child_process");
const FileIndex = require("../lib/file-index");

describe("file metadata worker", () => {
  let index;
  const root = path.resolve("/worker-fixture");
  const file = (name) => path.join(root, name);
  beforeEach(() => jasmine.useRealClock());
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

  function holdFirstPage() {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const request = index.request.bind(index);
    let holding = false;
    const spy = spyOn(index, "request").and.callFake(async (type, data) => {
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
    expect(index.revision).toBe(previous.revision);
    expect((await index.snapshot(null, previous)).items.map((item) => item.nPath)).toEqual([
      "new.js",
    ]);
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
      expect(snapshot.items.map((item) => item.fPath)).toEqual(names);
      expect(snapshot.items.map((item) => item.aPath)).toEqual(
        names.map((name) => path.join(project, name)),
      );
    });
  }

  it("lets repeated close calls await the same process termination", async () => {
    create();
    const first = index.close();
    const second = index.close();
    expect(second).toBe(first);
    await second;
    expect(index.worker.exitCode !== null || index.worker.signalCode !== null).toBe(true);
  });

  it("rejects current and queued work when a live worker loses its IPC channel", async () => {
    const fork = spyOn(childProcess, "fork").and.callFake(() =>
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
    const kill = spyOn(worker, "kill").and.callThrough();
    const inFlight = previous.snapshot(null);
    const shared = previous.snapshot(null);
    const queued = previous.apply([file("queued.js")], []);
    await Promise.all([
      expectAsync(inFlight).toBeRejectedWithError(/worker disconnected/),
      expectAsync(shared).toBeRejectedWithError(/worker disconnected/),
      expectAsync(queued).toBeRejectedWithError(/worker disconnected/),
    ]);
    expect(previous.pending.size).toBe(0);
    const retirement = previous.close();
    expect(previous.close()).toBe(retirement);
    await retirement;
    expect(kill).toHaveBeenCalledOnceWith("SIGKILL");
    expect(worker.exitCode !== null || worker.signalCode !== null).toBe(true);

    fork.and.callThrough();
    create();
    worker.emit("message", { id: 2, result: { count: 100 } });
    worker.emit("error", new Error("late error from the old transport"));
    await index.apply([file("replacement.js")], []);
    expect((await index.snapshot(null)).items.map((item) => item.nPath)).toEqual([
      "replacement.js",
    ]);
  });

  it("keeps transport and explicit shutdown errors separate when killing the worker fails", async () => {
    create();
    const failed = index;
    const worker = failed.worker;
    const transportError = new Error("The metadata transport failed");
    const killError = new Error("Could not stop the metadata worker");
    const kill = spyOn(worker, "kill").and.throwError(killError);

    try {
      await failed.tail;
      const request = failed.request("snapshot", { referencePath: null });
      const outcome = request.catch((error) => error);
      worker.emit("error", transportError);
      expect(await outcome).toBe(transportError);

      // The event listener has no awaiting caller during this turn.
      await new Promise((resolve) => setImmediate(resolve));
      const retirement = failed.close();
      expect(failed.close()).toBe(retirement);
      expect(await retirement.catch((error) => error)).toBe(killError);
    } finally {
      index = null;
      kill.and.callThrough();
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
    const rejection = expectAsync(pending).toBeRejected();
    await index.close();
    await rejection;
    await expectAsync(index.snapshot(null, snapshot)).toBeRejected();
    await expectAsync(index.apply([], [])).toBeRejected();
  });

  it("retains immutable snapshots and processes removals, reinsertion and slot reuse", async () => {
    create();
    await index.apply([file("c.js"), file("a.js"), file("b.js")], []);
    const first = await index.snapshot(file("current.js"));
    expect(first.items.map((item) => item.nPath)).toEqual(["a.js", "b.js", "c.js"]);
    expect(await index.snapshot(file("other.js"), first)).toBe(first);
    const unchanged = first.items[2];
    await index.apply([file("d.js")], [file("b.js")]);
    const second = await index.snapshot(file("current.js"), first);
    expect(second.items.map((item) => item.nPath)).toEqual(["a.js", "c.js", "d.js"]);
    expect(second.items[1]).toBe(unchanged);
    expect(first.items.map((item) => item.nPath)).toEqual(["a.js", "b.js", "c.js"]);
    expect(index.slots.length).toBe(3);
    await index.apply([file("b.js")], [file("d.js")]);
    expect((await index.snapshot(null, second)).items.map((item) => item.nPath)).toEqual([
      "a.js",
      "b.js",
      "c.js",
    ]);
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
    expect([...index.items.keys()].sort()).toEqual(
      names
        .filter((name) => !matcher.matches(name))
        .map(file)
        .sort(),
    );
  });

  it("applies every removal before additions even when a delta spans batches", async () => {
    create();
    const paths = Array.from({ length: 2050 }, (_, i) => file(`file-${i}.js`));
    await index.apply(paths, []);
    await index.apply([paths.at(-1)], paths);
    expect((await index.snapshot(null)).items.map((item) => item.aPath)).toEqual([paths.at(-1)]);
  });

  it("cancels one snapshot without poisoning later updates and terminates pending work", async () => {
    create();
    await index.apply([file("a.js")], []);
    const controller = new AbortController();
    // DialogSource uses string reasons, not just the default DOMException.
    controller.abort("closed");
    await expectAsync(index.snapshot(null, null, controller.signal)).toBeRejected();
    await index.apply([file("b.js")], []);
    expect((await index.snapshot(null)).items.length).toBe(2);
    const pending = index.snapshot(file("sub/current.js"));
    const rejected = expectAsync(pending).toBeRejected();
    await index.close();
    await rejected;
    expect(index.pending.size).toBe(0);
  });

  it("releases a cancelled finder while another finder receives the shared pages", async () => {
    create();
    const paths = Array.from({ length: 8194 }, (_, i) => file(`file-${i}.js`));
    await index.apply(paths, []);
    const { entered, release, spy } = holdFirstPage();
    const controller = new AbortController();
    const first = index.snapshot(file("first.js"), null, controller.signal).catch((error) => error);
    const second = index.snapshot(file("second.js"));
    try {
      await entered;
      controller.abort("first finder closed");
      const failure = await Promise.race([first, new Promise((resolve) => setImmediate(resolve))]);
      expect(failure?.name).toBe("AbortError");
      expect(failure?.cause).toBe("first finder closed");
    } finally {
      release();
    }
    const snapshot = await second;
    expect(snapshot.items.map(({ aPath }) => aPath)).toEqual(paths.sort());
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.bySlot)).toBe(true);
    expect(await index.snapshot(file("third.js"))).toBe(snapshot);
    expect(spy.calls.allArgs().filter(([type]) => type === "page").length).toBe(2);
  });

  it("stops requesting pages when the last finder cancels", async () => {
    create();
    const paths = Array.from({ length: 8194 }, (_, i) => file(`file-${i}.js`));
    await index.apply(paths, []);
    const { entered, release, spy } = holdFirstPage();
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
      expect(cancelled?.map(({ reason }) => reason?.name)).toEqual(["AbortError", "AbortError"]);
    } finally {
      release();
    }
    await index.tail;
    expect(spy.calls.allArgs().filter(([type]) => type === "page").length).toBe(1);
    expect((await index.snapshot(file("third.js"))).items.length).toBe(8194);
  });

  it("keeps a snapshot queued after an update separate from the pending older revision", async () => {
    create();
    await index.apply([file("a.js")], []);
    const { entered, release } = holdFirstPage();
    const first = index.snapshot(file("first.js"));
    await entered;
    const update = index.apply([file("b.js")], [file("a.js")]);
    const second = index.snapshot(file("second.js"));
    release();

    await update;
    const old = await first;
    const current = await second;
    expect(old.items.map(({ nPath }) => nPath)).toEqual(["a.js"]);
    expect(current.items.map(({ nPath }) => nPath)).toEqual(["b.js"]);
    expect(current.revision).toBe(old.revision + 1);
  });
});
