const path = require("node:path");
const { PathProximity, pathDepth, referenceDirectory } = require("./path-proximity");

const items = new Map();
const freeSlots = [];
let roots,
  rules,
  caseInsensitive,
  nextSlot = 0;
// Only retain additions still awaiting their first snapshot. A hidden picker
// can otherwise keep every temporary filename from every checkout.
const additions = new Set();
let ordered = [],
  removedFromOrder = false,
  proximity;
let snapshot, pathSearch;

function ignored(relative) {
  if (rules.length === 0) return false;
  let prefix = "";
  for (const part of relative.replace(/\\/g, "/").split("/").filter(Boolean)) {
    prefix = prefix ? `${prefix}/${part}` : part;
    if (rules.some(({ anchored, regex }) => regex.test(anchored ? prefix : part))) return true;
  }
  return false;
}

function prepare(aPath) {
  const full = process.platform === "win32" ? aPath.replaceAll("/", "\\") : aPath;
  const comparable = caseInsensitive ? full.toLowerCase() : full;
  let pPath = null,
    fPath = full,
    rootIndex;
  for (let index = 0; index < roots.length; index++) {
    const root = roots[index];
    for (const { prefix, directoryPrefix } of root.prefixes) {
      const relative =
        comparable === prefix
          ? ""
          : comparable.startsWith(directoryPrefix)
            ? comparable.length === full.length
              ? full.slice(directoryPrefix.length)
              : full
                  // Case folding can expand a character (İ → i + combining dot).
                  // Directory boundaries survive it, original character offsets do not.
                  .split(path.sep)
                  .slice(directoryPrefix.split(path.sep).length - 1)
                  .join(path.sep)
            : null;
      if (relative !== null) {
        if (relative.length < fPath.length) {
          pPath = root.path;
          rootIndex = index;
          fPath = relative;
        }
        break;
      }
    }
  }
  if (!pPath || !fPath) return null;
  // The shared index supplies canonical paths. Resolve exceptional spellings
  // from alternate roots and custom providers only when necessary.
  const canonical =
    full === aPath &&
    full.startsWith(roots[rootIndex].canonical) &&
    full.length === roots[rootIndex].canonical.length + fPath.length &&
    !/(?:^|[/\\])\.{1,2}(?:[/\\]|$)|[/\\]{2}|[/\\]$/.test(fPath);
  if (!canonical) fPath = path.normalize(fPath);
  if (ignored(fPath)) return null;
  return {
    rootIndex,
    fPath,
    aPath: canonical ? aPath : path.join(pPath, fPath),
    slot: freeSlots.length ? freeSlots.pop() : nextSlot++,
  };
}

function materialize() {
  if (!additions.size && !removedFromOrder) return;
  const added = [...additions];
  additions.clear();
  added.sort(compare);
  // Merge the small sorted delta into the unchanged order; never re-sort the corpus.
  if (!ordered.length) ordered = added;
  else {
    const merged = [];
    let cursor = 0;
    for (const item of ordered) {
      if (!item) continue;
      while (cursor < added.length && compare(added[cursor], item) < 0)
        merged.push(added[cursor++]);
      merged.push(item);
    }
    while (cursor < added.length) merged.push(added[cursor++]);
    ordered = merged;
  }
  for (let i = 0; i < ordered.length; i++) ordered[i].position = i;
  removedFromOrder = false;
}
function compare(a, b) {
  return a.aPath < b.aPath ? -1 : a.aPath > b.aPath ? 1 : 0;
}

process.on("message", ({ id, type, ...data }) => {
  try {
    let result;
    if (type === "init") {
      ({ roots, rules, caseInsensitive } = data);
      for (const root of roots) {
        root.canonical = root.path.endsWith(path.sep) ? root.path : root.path + path.sep;
        root.prefixes = root.paths.map((name) => {
          const prefix = caseInsensitive ? name.toLowerCase() : name;
          return {
            prefix,
            directoryPrefix: prefix.endsWith(path.sep) ? prefix : prefix + path.sep,
          };
        });
      }
    } else if (type === "apply") {
      pathSearch = null;
      const added = new Uint32Array(data.added.length * 5);
      let written = 0;
      const removed = [];
      let aliases;
      for (const key of data.removed) {
        const item = items.get(key);
        if (item) {
          removed.push(item.slot);
          if (!additions.delete(item)) {
            ordered[item.position] = null;
            removedFromOrder = true;
          }
          proximity?.files.delete(item.aPath);
          proximity?.directories.delete(path.dirname(item.aPath));
          freeSlots.push(item.slot);
          items.delete(key);
        }
      }
      for (let i = 0; i < data.added.length; i++) {
        const key = data.added[i];
        if (items.has(key)) continue;
        const item = prepare(key);
        if (item) {
          const { aPath, fPath, slot, rootIndex } = item;
          const record = { aPath, slot, position: -1 };
          items.set(key, record);
          additions.add(record);
          // Return offsets into the caller's batch instead of round-tripping
          // three copies of each path through V8 serialization.
          if (aPath !== key || !key.endsWith(fPath))
            (aliases ??= new Map()).set(i, { aPath, fPath });
          added[written++] = i;
          added[written++] = slot;
          added[written++] = rootIndex;
          added[written++] = fPath.length;
          added[written++] = pathDepth(fPath);
        }
      }
      result = { added: added.subarray(0, written), removed, aliases };
    } else if (type === "matchPaths") {
      pathSearch ??= require("./path-candidates").createPathSearch();
      result = pathSearch(items.values(), data.options);
    } else if (type === "snapshot") {
      materialize();
      if (proximity?.directory !== referenceDirectory(data.referencePath))
        proximity = new PathProximity(data.referencePath);
      snapshot = ordered;
      result = { count: snapshot.length };
    } else if (type === "page") {
      const end = Math.min(snapshot.length, data.offset + data.limit);
      const values = new Uint32Array((end - data.offset) * 2);
      for (let i = data.offset; i < end; i++) {
        const item = snapshot[i];
        values[(i - data.offset) * 2] = item.slot;
        values[(i - data.offset) * 2 + 1] = proximity.distanceTo(item.aPath);
      }
      result = values;
    } else throw new Error(`Unknown file-index request: ${type}`);
    process.send({ id, result });
  } catch (error) {
    process.send({ id, error: error.message });
  }
});
