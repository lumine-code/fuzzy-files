const path = require("node:path");

const SUGGESTIONS_PER_SCOPE = 10;
const MAX_MATCHES = 8192;
const MAX_PREFIX_LENGTH = 512;

function withForwardSlashes(value, platform = path) {
  return value.replaceAll(platform.sep, "/");
}

function fuzzyScore(candidate, needle) {
  const directIndex = candidate.indexOf(needle);
  if (directIndex >= 0) return 1000 - directIndex - candidate.length / 1000;
  let cursor = 0;
  let gaps = 0;
  for (const character of needle) {
    const index = candidate.indexOf(character, cursor);
    if (index < 0) return Number.NEGATIVE_INFINITY;
    gaps += index - cursor;
    cursor = index + 1;
  }
  return 100 - gaps - candidate.length / 1000;
}

function isInsideRoot(relative, platform = path) {
  return (
    relative !== ".." && !relative.startsWith(".." + platform.sep) && !platform.isAbsolute(relative)
  );
}

function compareCandidates(left, right) {
  return right.rank - left.rank || left.distance - right.distance;
}

function relativeTo(directory, platform) {
  // The index supplies normalized absolute file names. Only slice a complete,
  // case-sensitive directory prefix. Alternate spellings and other roots need
  // the platform's relative path semantics.
  const prefix = directory.endsWith(platform.sep) ? directory : directory + platform.sep;
  return (file) =>
    file.startsWith(prefix) ? file.slice(prefix.length) : platform.relative(directory, file);
}

function rankPaths(
  items,
  { rootPath, currentDirectory, requestedDirectory, directoryGiven, query, literal },
  platform = path,
  matching,
) {
  const projectPath = relativeTo(rootPath, platform);
  const localPath = relativeTo(currentDirectory, platform);
  const requestedPath = relativeTo(requestedDirectory, platform);
  // Slash normalization cannot change an index or a gap when neither
  // separator occurs in the query.
  const normalize = platform.sep !== "/" && (query.includes("/") || query.includes(platform.sep));
  const ranked = [];
  for (const item of items) {
    const { aPath: filePath } = item;
    const projectRelativePath = projectPath(filePath);
    if (!isInsideRoot(projectRelativePath, platform)) continue;
    const displayPath = directoryGiven ? requestedPath(filePath) : projectRelativePath;
    if (directoryGiven && !isInsideRoot(displayPath, platform)) continue;

    // Empty prefixes rank by distance, without any string scoring.
    let rank = 0;
    if (query) {
      const match = (
        normalize ? withForwardSlashes(displayPath, platform) : displayPath
      ).toLowerCase();
      if (literal) {
        if (!match.startsWith(query)) continue;
        rank = 1000 - displayPath.length / 1000;
      } else {
        rank = fuzzyScore(match, query);
        if (!Number.isFinite(rank)) continue;
      }
    }
    // One extra entry signals that the retained subset would be incomplete.
    if (matching && matching.length <= MAX_MATCHES) matching.push(item);
    const last = ranked.length === SUGGESTIONS_PER_SCOPE ? ranked.at(-1) : null;
    if (last && rank < last.rank) continue;
    const relativePath = localPath(filePath);
    let distance = 1;
    for (
      let i = relativePath.indexOf(platform.sep);
      i >= 0;
      i = relativePath.indexOf(platform.sep, i + 1)
    )
      distance++;
    if (last && rank === last.rank && distance >= last.distance) continue;
    // Keep insertion order for ties. Never allocate a full result set.
    if (last) ranked.pop();
    ranked.push({ filePath, relativePath, projectRelativePath, displayPath, rank, distance });
    ranked.sort(compareCandidates);
  }
  return ranked;
}

// A longer prefix can only remove matches in the same scope. Retain all
// of them in index order or keep none: a file outside the first ten can
// become the best match on the next key. The worker resets this on edits.
function createPathSearch(platform = path) {
  let previous;
  return function search(items, options) {
    const { rootPath, currentDirectory, requestedDirectory, directoryGiven, query, literal } =
      options;
    if (
      previous &&
      previous.rootPath === rootPath &&
      previous.currentDirectory === currentDirectory &&
      previous.requestedDirectory === requestedDirectory &&
      previous.directoryGiven === directoryGiven &&
      previous.literal === literal &&
      query.startsWith(previous.query)
    ) {
      items = previous.matching;
    }
    const matching = query && query.length <= MAX_PREFIX_LENGTH ? [] : null;
    const result = rankPaths(items, options, platform, matching);
    previous = matching && matching.length <= MAX_MATCHES ? { ...options, matching } : null;
    return result;
  };
}

module.exports = { rankPaths, createPathSearch, isInsideRoot, withForwardSlashes };
