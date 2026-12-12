const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { DefaultScopes } = require("./path-default-scopes");
const { OptionScopes } = require("./path-option-scopes");
const { relativePathContext, scopePathContext } = require("./path-context");
const { decodePathPrefix, encodePath } = require("./path-encoding");
const pathRequest = require("./path-request");

const SUGGESTIONS_PER_SCOPE = 10;

function withForwardSlashes(value) {
  return value.replaceAll(path.sep, "/");
}

function fuzzyScore(candidate, needle) {
  if (!needle) return 0;
  const text = candidate.toLowerCase();
  const directIndex = text.indexOf(needle);
  if (directIndex >= 0) return 1000 - directIndex - text.length / 1000;

  let cursor = 0;
  let gaps = 0;
  for (const character of needle) {
    const index = text.indexOf(character, cursor);
    if (index < 0) return Number.NEGATIVE_INFINITY;
    gaps += index - cursor;
    cursor = index + 1;
  }
  return 100 - gaps - text.length / 1000;
}

function lineForRequest({ editor, bufferPosition }) {
  const configured = lumine.config.get("fuzzy-files.pathCompletion.maximumContextLength");
  const limit = Math.min(
    require("node:buffer").constants.MAX_STRING_LENGTH,
    Number.isSafeInteger(configured) && configured > 0 ? configured : 65536,
  );
  if (bufferPosition.column > limit) return null;
  return editor.getTextInRange([[bufferPosition.row, 0], bufferPosition]);
}

function appliesTo(scope, activeScopes) {
  const sourceScopes = Array.isArray(scope.scopes) ? scope.scopes : [scope.scopes];
  return sourceScopes.some((name) => name === "*" || activeScopes.has(name));
}

function scopeMatch(scope, line) {
  if (scope.pathSyntax) return relativePathContext(line);
  const prefixes = Array.isArray(scope.prefixes) ? scope.prefixes : [scope.prefixes];
  return scopePathContext(line, prefixes, { encoding: scope.pathEncoding });
}

function isInsideRoot(relative) {
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function compareCandidates(left, right) {
  return right.rank - left.rank || left.distance - right.distance;
}

function projectDirectoryForEditor(editor) {
  const filePath = editor.getPath();
  if (!filePath) return null;
  return lumine.project.getDirectories().find((directory) => directory.contains(filePath)) || null;
}

function imageIcon(filePath) {
  const url = pathToFileURL(filePath).href.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return `<img class="fuzzy-files-path-image" src="${url}" alt="" />`;
}

class PathsProvider {
  // The package owns the file model and its subscription. Constructing a
  // provider and consuming it never initializes the model or the finder UI.
  constructor(source) {
    this.source = source;
    this.activationGeneration = source.activationGeneration;
    this.scopeSelector = "*";
    this.inclusionPriority = 1;
    this.reloadScopes();
  }

  get enabled() {
    return (
      this.source.disposables != null &&
      this.activationGeneration === this.source.activationGeneration &&
      lumine.config.get("fuzzy-files.pathCompletion.enabled") !== false
    );
  }

  reloadScopes() {
    this.scopes = [...(lumine.config.get("fuzzy-files.pathCompletion.scopes") || [])];
    if (!lumine.config.get("fuzzy-files.pathCompletion.ignoreBuiltinScopes")) {
      this.scopes.push(...DefaultScopes);
    }
    for (const [key, scopes] of Object.entries(OptionScopes)) {
      if (lumine.config.get(`fuzzy-files.pathCompletion.${key}`)) this.scopes.push(...scopes);
    }
  }

  suggestionsForScope(scope, request, context) {
    // A path is completed relative to the file holding it, so an editor with no
    // path has nothing to be relative to and nothing to resolve `./` against.
    const editorPath = request.editor.getPath();
    const projectDirectory = projectDirectoryForEditor(request.editor);
    if (!editorPath || !projectDirectory) return [];

    const rootPath = projectDirectory.getPath();
    const currentDirectory = path.dirname(editorPath);

    const { pathPrefix } = context;
    const lookupPrefix = decodePathPrefix(context, scope.pathEncoding);
    const hasTrailingSlash = lookupPrefix.endsWith("/");
    const directoryGiven = /^\.{1,2}\//.test(lookupPrefix);
    const parsedPrefix = path.parse(lookupPrefix);
    if (hasTrailingSlash) {
      parsedPrefix.dir = path.join(parsedPrefix.dir, parsedPrefix.base);
      parsedPrefix.base = "";
    }

    const query = (directoryGiven ? parsedPrefix.base : lookupPrefix).toLowerCase();
    const literal = !context.quoted && /\s/.test(query);
    const normalizeSlashes = lumine.config.get("fuzzy-files.pathCompletion.normalizeSlashes");
    const showImages = lumine.config.get("fuzzy-files.pathCompletion.imagePreview");
    const imagePattern = /\.(?:apng|cur|gif|ico|jpe?g|jfif|pjp|png|svg)$/i;

    const requestedDirectory = path.resolve(currentDirectory, parsedPrefix.dir);
    // Never step outside the project. The index cannot offer a file from outside
    // a root, but a `../../..` prefix still matches every file in the root and
    // would display each one relative to a directory above it.
    if (!isInsideRoot(path.relative(rootPath, requestedDirectory))) return [];

    const ranked = [];
    for (const { aPath: filePath } of this.source.itemsByPath.values()) {
      const projectRelativePath = path.relative(rootPath, filePath);
      if (!isInsideRoot(projectRelativePath)) continue;
      const displayPath = directoryGiven
        ? path.relative(requestedDirectory, filePath)
        : projectRelativePath;
      if (directoryGiven && !isInsideRoot(displayPath)) continue;
      const matchText = withForwardSlashes(displayPath);
      // In an unquoted path a space may also introduce prose. Only a literal
      // filename prefix can extend that span; ordinary basename queries stay fuzzy.
      const rank = literal
        ? matchText.toLowerCase().startsWith(query)
          ? 1000 - matchText.length / 1000
          : Number.NEGATIVE_INFINITY
        : fuzzyScore(matchText, query);
      if (!Number.isFinite(rank)) continue;
      if (ranked.length === SUGGESTIONS_PER_SCOPE && rank < ranked.at(-1).rank) continue;

      const relativePath = path.relative(currentDirectory, filePath);
      const candidate = {
        filePath,
        relativePath,
        projectRelativePath,
        displayText: normalizeSlashes ? matchText : displayPath,
        rank,
        distance: relativePath.split(path.sep).length,
      };
      // Keep input order for ties. Only the displayed candidates need
      // insertion rewrites, escaping and image previews.
      if (ranked.length === SUGGESTIONS_PER_SCOPE) {
        if (compareCandidates(candidate, ranked.at(-1)) >= 0) continue;
        ranked.pop();
      }
      ranked.push(candidate);
      ranked.sort(compareCandidates);
    }

    return ranked.map(({ filePath, relativePath, projectRelativePath, displayText }) => {
      let text = scope.relative === false ? filePath : relativePath;
      if (
        scope.relative !== false &&
        scope.includeCurrentDirectory !== false &&
        !text.startsWith(`.${path.sep}`) &&
        !text.startsWith(`..${path.sep}`)
      ) {
        text = `.${path.sep}${text}`;
      }
      if (scope.projectRelativePath) text = projectRelativePath;
      if (normalizeSlashes) text = withForwardSlashes(text);
      for (const replacement of scope.replaceOnInsert || []) {
        try {
          text = text.replace(new RegExp(replacement[0]), replacement[1]);
        } catch (error) {
          console.warn("fuzzy-files: Invalid insertion replacement", replacement, error);
        }
      }
      text = encodePath(text, context, scope.pathEncoding);

      return {
        text,
        replacementPrefix: pathPrefix,
        displayText,
        type: "import",
        iconHTML: showImages && imagePattern.test(filePath) ? imageIcon(filePath) : undefined,
      };
    });
  }

  getSuggestions(request) {
    return pathRequest(this, request, (current) => this.suggestionsForRequest(request, current));
  }

  async suggestionsForRequest(request, current) {
    if (!request.editor.getPath()) return [];
    const activeScopes = new Set(request.scopeDescriptor.getScopesArray());
    const scopes = this.scopes.filter((scope) => appliesTo(scope, activeScopes));
    if (!scopes.length) return [];
    const line = lineForRequest(request);
    if (line == null) return [];
    // Language-specific rules decide insertion before the generic path trigger.
    const matches = [];
    for (const fallback of [false, true]) {
      for (const scope of scopes) {
        if (Boolean(scope.fallback) !== fallback) continue;
        const match = scopeMatch(scope, line);
        if (match) matches.push({ scope, match });
      }
      if (matches.length) break;
    }
    // Subscribing starts a crawl. Wait until a scope actually needs project paths.
    if (!matches.length || !current() || !projectDirectoryForEditor(request.editor)) return [];
    this.source.observeIndex();
    await this.source.whenPrepared();
    if (!current()) return [];

    return matches.flatMap(({ scope, match }) => this.suggestionsForScope(scope, request, match));
  }

  get suggestionPriority() {
    return lumine.config.get("fuzzy-files.pathCompletion.suggestionPriority");
  }
}

module.exports = PathsProvider;
