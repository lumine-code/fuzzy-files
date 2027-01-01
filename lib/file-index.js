const childProcess = require("node:child_process");
const path = require("node:path");
const { waitWithSignal } = require("lumine");
const { referenceDirectory } = require("./path-proximity");

// Slot and distance are two uint32s, so replies carry at most 64 KiB of pairs.
const SNAPSHOT_PAGE_SIZE = 8192;

// Keep snapshot rows in one fixed shape. Ranking reads the same fields on
// every match, including when a page mixes previously seen and new files.
function snapshotRow(source, distance) {
  return Object.freeze({
    key: source.key,
    slot: source.slot,
    id: source.id,
    pPath: source.pPath,
    fPath: source.fPath,
    aPath: source.aPath,
    nPath: source.nPath,
    searchPath: source.searchPath,
    depthPath: source.depthPath,
    depthDivisor: source.depthDivisor,
    distance,
  });
}

function cancelSnapshot(reason) {
  throw Object.assign(new Error("File snapshot cancelled", { cause: reason }), {
    name: "AbortError",
  });
}

function checkSignal(signal) {
  if (signal?.aborted) cancelSnapshot(signal.reason);
}

// One metadata worker owns the package's shared index. Filtering remains per list.
module.exports = class FileIndex {
  constructor(options) {
    this.pending = new Map();
    this.nextId = 0;
    this.items = new Map();
    this.slots = [];
    this.revision = 0;
    this.snapshotOwner = {};
    this.pathRead = Promise.resolve();
    this.snapshotRequests = new Map();
    this.lastSnapshot = null;
    this.roots = options.roots;
    // Electron renderers cannot create Node worker_threads. A Node-mode helper
    // keeps the native path semantics without enabling Node in browser workers.
    this.worker = childProcess.fork(path.join(__dirname, "file-index-worker.js"), [], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      execArgv: [],
      windowsHide: true,
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.worker.on("message", ({ id, result, error }) => {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      if (error) request.reject(new Error(error));
      else request.resolve(result);
    });
    this.worker.on("error", (error) => this.close(error));
    this.worker.once("disconnect", () => this.close(new Error("File index worker disconnected")));
    this.worker.once("exit", (code) => {
      if (!this.closed) this.close(new Error(`File index worker exited (${code})`));
    });
    this.tail = this.request("init", options);
    void this.tail.catch(() => {});
  }

  request(type, data = {}) {
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.send({ ...data, id, type }, (error) => {
          if (error) this.close(error);
        });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  enqueue(callback) {
    const operation = this.tail.then(async () => {
      if (this.closed) throw this.closed;
      const result = await callback();
      if (this.closed) throw this.closed;
      return result;
    });
    // The serialization barrier needs completion only. Retaining a fulfilled
    // snapshot here would defeat lastSnapshot's weak reference.
    this.tail = operation.then(
      () => undefined,
      (error) => {
        if (error.name !== "AbortError") throw error;
      },
    );
    void this.tail.catch(() => {});
    void operation.catch(() => {});
    return operation;
  }

  // Keep at most one completion scan in flight. A newer keystroke can
  // invalidate queued requests without making the picker wait for them.
  matchPaths(options, current) {
    const read = this.pathRead.then(() =>
      current() ? this.request("matchPaths", { options }) : [],
    );
    // This is a read of the prepared index. Failure must not break later
    // writes or retain the result once the consumer releases it.
    this.pathRead = read.then(
      () => undefined,
      () => undefined,
    );
    return read;
  }

  apply(added, removed) {
    // A snapshot requested after this update must wait for the new index,
    // even if an equivalent read is still draining ahead of it.
    this.snapshotRequests.clear();
    return this.enqueue(async () => {
      let changed = false;
      for (const [kind, paths] of [
        ["removed", removed],
        ["added", added],
      ]) {
        for (let offset = 0; offset < paths.length; offset += 2048) {
          const result = await this.request("apply", {
            added: kind === "added" ? paths.slice(offset, offset + 2048) : [],
            removed: kind === "removed" ? paths.slice(offset, offset + 2048) : [],
          });
          for (const slot of result.removed) {
            this.items.delete(this.slots[slot].key);
            this.slots[slot] = null;
            changed = true;
          }
          const rows = result.added;
          for (let i = 0; i < rows.length; i += 5) {
            const input = rows[i],
              slot = rows[i + 1],
              root = rows[i + 2];
            const key = paths[offset + input];
            const alias = result.aliases?.get(input);
            const fPath = alias?.fPath ?? key.slice(-rows[i + 3]);
            const nPath = path.basename(fPath);
            const depthDivisor = Math.sqrt(rows[i + 4]);
            const pPath = this.roots[root].path;
            const absolutePath = alias?.aPath ?? key;
            const item = {
              key,
              slot,
              id: absolutePath,
              pPath,
              fPath,
              aPath: absolutePath,
              nPath,
              searchPath: this.roots.length > 1 ? path.join(path.basename(pPath), fPath) : fPath,
              depthPath: fPath,
              depthDivisor,
            };
            this.items.set(item.key, item);
            this.slots[item.slot] = item;
            changed = true;
          }
        }
      }
      if (changed) this.revision++;
      return changed;
    });
  }

  async snapshot(referencePath, previous, signal) {
    checkSignal(signal);
    const directory = referenceDirectory(referencePath);
    let request = this.snapshotRequests.get(directory);
    if (!request) {
      const controller = new AbortController();
      const work = this.enqueue(() =>
        this.readSnapshot(referencePath, directory, previous, controller.signal),
      );
      request = { controller, work, waiters: 0 };
      this.snapshotRequests.set(directory, request);
      const clear = () => {
        if (this.snapshotRequests.get(directory) === request)
          this.snapshotRequests.delete(directory);
      };
      void work.then(clear, clear);
    }

    request.waiters++;
    try {
      const snapshot = await waitWithSignal(request.work, signal, cancelSnapshot);
      checkSignal(signal);
      return snapshot;
    } finally {
      if (--request.waiters === 0) {
        if (this.snapshotRequests.get(directory) === request)
          this.snapshotRequests.delete(directory);
        request.controller.abort();
      }
    }
  }

  async readSnapshot(referencePath, directory, previous, signal) {
    checkSignal(signal);
    if (previous?.owner !== this.snapshotOwner) previous = null;
    const last = this.lastSnapshot?.deref();
    for (const snapshot of [previous, last]) {
      if (
        snapshot?.revision === this.revision &&
        referenceDirectory(snapshot.referencePath) === directory
      )
        return snapshot;
    }
    const { count } = await this.request("snapshot", { referencePath });
    checkSignal(signal);
    const items = [],
      bySlot = [];
    for (let offset = 0; offset < count; offset += SNAPSHOT_PAGE_SIZE) {
      const values = await this.request("page", { offset, limit: SNAPSHOT_PAGE_SIZE });
      checkSignal(signal);
      for (let index = 0; index < values.length; index += 2) {
        const slot = values[index],
          distance = values[index + 1];
        const old = previous?.bySlot[slot];
        const item =
          old?.distance === distance && old.aPath === this.slots[slot].aPath
            ? old
            : snapshotRow(this.slots[slot], distance);
        items.push(item);
        bySlot[slot] = item;
      }
    }
    const snapshot = Object.freeze({
      owner: this.snapshotOwner,
      revision: this.revision,
      referencePath,
      items: Object.freeze(items),
      bySlot: Object.freeze(bySlot),
    });
    this.lastSnapshot = new WeakRef(snapshot);
    return snapshot;
  }

  close(error = Object.assign(new Error("File index closed"), { name: "AbortError" })) {
    if (this.closed) return this.closing;
    this.closed = error;
    this.snapshotRequests.clear();
    this.lastSnapshot = null;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    const worker = this.worker;
    if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    const { promise, resolve, reject } = Promise.withResolvers();
    this.closing = promise;
    // Transport events can start closing before a caller is awaiting exit.
    void promise.catch(() => {});
    worker.once("exit", resolve);
    try {
      worker.kill(worker.connected === false ? "SIGKILL" : undefined);
    } catch (error) {
      worker.removeListener("exit", resolve);
      reject(error);
    }
    return this.closing;
  }
};
