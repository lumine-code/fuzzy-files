const path = require("node:path");
const { DefaultScopes } = require("./path-default-scopes");
const { OptionScopes } = require("./path-option-scopes");
const { relativePathContext, scopePathContext } = require("./path-context");
const { decodePathPrefix, encodePath } = require("./path-encoding");
const { pathRequest, lineForRequest } = require("./path-request");
const { rankPaths, isInsideRoot, withForwardSlashes } = require("./path-candidates");

// Keep short, already prepared lists local. For larger projects the
// existing file index can return the top rows without copying the corpus.
const LOCAL_PATH_LIMIT = 256;

function appliesTo(scope, activeScopes) {
  const sourceScopes = Array.isArray(scope.scopes) ? scope.scopes : [scope.scopes];
  return sourceScopes.some((name) => name === "*" || activeScopes.has(name));
}

function scopeMatch(scope, line) {
  if (scope.pathSyntax) return relativePathContext(line);
  const prefixes = Array.isArray(scope.prefixes) ? scope.prefixes : [scope.prefixes];
  return scopePathContext(line, prefixes, { encoding: scope.pathEncoding });
}

function projectDirectoryForEditor(editor) {
  const filePath = editor.getPath();
  if (!filePath) return null;
  return lumine.project.getDirectories().find((directory) => directory.contains(filePath)) || null;
}

function imageIcon(filePath) {
  const url = lumine.application
    .getMediaURL(filePath)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;");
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

  candidatesForScope(scope, request, context, current) {
    // A path is completed relative to the file holding it, so an editor with no
    // path has nothing to be relative to and nothing to resolve `./` against.
    const editorPath = request.editor.getPath();
    const projectDirectory = projectDirectoryForEditor(request.editor);
    if (!editorPath || !projectDirectory) return [];

    const rootPath = projectDirectory.getPath();
    const currentDirectory = path.dirname(editorPath);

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
    const requestedDirectory = path.resolve(currentDirectory, parsedPrefix.dir);
    // Never step outside the project. The index cannot offer a file from outside
    // a root, but a `../../..` prefix still matches every file in the root and
    // would display each one relative to a directory above it.
    if (!isInsideRoot(path.relative(rootPath, requestedDirectory))) return [];

    const options = {
      rootPath,
      currentDirectory,
      requestedDirectory,
      directoryGiven,
      query,
      literal,
    };
    return this.source.itemsByPath.size <= LOCAL_PATH_LIMIT
      ? rankPaths(this.source.itemsByPath.values(), options)
      : this.source.fileIndex.matchPaths(options, current);
  }

  suggestionsForScope(scope, context, ranked) {
    const normalizeSlashes = lumine.config.get("fuzzy-files.pathCompletion.normalizeSlashes");
    const showImages = lumine.config.get("fuzzy-files.pathCompletion.imagePreview");
    const imagePattern = /\.(?:apng|cur|gif|ico|jpe?g|jfif|pjp|png|svg)$/i;
    return ranked.map(({ filePath, relativePath, projectRelativePath, displayPath }) => {
      const displayText = normalizeSlashes ? withForwardSlashes(displayPath) : displayPath;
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
        replacementPrefix: context.pathPrefix,
        displayText,
        type: "import",
        iconHTML: showImages && imagePattern.test(filePath) ? imageIcon(filePath) : undefined,
      };
    });
  }

  getSuggestions(request) {
    return pathRequest(this, request, (current) => this.suggestionsForRequest(request, current));
  }

  async suggestionsForRequest(request, current, captured) {
    if (!request.editor.getPath()) return [];
    const activeScopes = new Set(request.scopeDescriptor.getScopesArray());
    const active = this.scopes;
    const scopes = active.filter((scope) => appliesTo(scope, activeScopes));
    if (!scopes.length) return [];
    const line = lineForRequest(request, captured);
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
    // A replacement index or scope table can arrive while a read is in flight.
    // Retry an updated index, but never reuse a retired scope or document.
    while (current() && active === this.scopes) {
      await this.source.whenPrepared();
      if (!current() || active !== this.scopes) return [];
      const revision = this.source.sourceRevision;
      const ready = () =>
        current() && active === this.scopes && this.source.sourceRevision === revision;
      let results;
      try {
        results = await Promise.all(
          matches.map(({ scope, match }) => this.candidatesForScope(scope, request, match, ready)),
        );
      } catch (error) {
        // Replacing a project or changing ignore rules closes the old worker.
        if (revision === this.source.sourceRevision) throw error;
        continue;
      }
      // Only run insertion rewrites and resolve thumbnails after all scopes
      // agree on the same revision. A discarded response has no side effects.
      if (ready())
        return matches.flatMap(({ scope, match }, i) =>
          this.suggestionsForScope(scope, match, results[i]),
        );
    }
    return [];
  }

  get suggestionPriority() {
    return lumine.config.get("fuzzy-files.pathCompletion.suggestionPriority");
  }
}

module.exports = PathsProvider;
