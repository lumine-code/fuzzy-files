// Publishing autocomplete stays synchronous. Its path parsers and scope tables
// are only needed when an editor actually requests suggestions.
const { pathRequest, lineForRequest } = require("./path-request");

// Every built-in path starts with a quote, a relative path marker or
// a language-specific unquoted prefix. Keep this check conservative so
// ordinary expressions need no parser import on the first keystroke.
const possiblePath = /['"`]|\.[/\\]|(?:^\s*(?:from|import)|@import|#include)\s|url\(/i;

module.exports = class LazyPathsProvider {
  constructor(source) {
    this.source = source;
    this.activationGeneration = source.activationGeneration;
    this.scopeSelector = "*";
    this.inclusionPriority = 1;
    this.provider = null;
    this.pendingProvider = null;
  }

  get enabled() {
    return (
      this.source.disposables != null &&
      this.activationGeneration === this.source.activationGeneration &&
      lumine.config.get("fuzzy-files.pathCompletion.enabled") !== false
    );
  }

  get suggestionPriority() {
    return lumine.config.get("fuzzy-files.pathCompletion.suggestionPriority");
  }

  reloadScopes() {
    this.provider?.reloadScopes();
  }

  importProvider() {
    return import("./paths-provider.js").then((module) => module.default ?? module);
  }

  loadProvider() {
    if (this.provider) return Promise.resolve(this.provider);
    if (!this.pendingProvider) {
      this.pendingProvider = this.importProvider()
        .then((PathsProvider) => {
          if (!this.enabled) return null;
          this.provider = new PathsProvider(this.source);
          return this.provider;
        })
        .finally(() => {
          this.pendingProvider = null;
        });
    }
    return this.pendingProvider;
  }

  getSuggestions(request) {
    return pathRequest(this, request, async (isCurrent) => {
      let line;
      if (!this.provider && !this.pendingProvider) {
        if (!request.editor.getPath()) return [];
        // Custom regexes may match even a word or an empty prefix.
        if (
          !lumine.config.get("fuzzy-files.pathCompletion.scopes")?.length &&
          !lumine.config.get("fuzzy-files.pathCompletion.ignoreBuiltinScopes")
        ) {
          line = lineForRequest(request);
          if (line == null) return [];
          if (!possiblePath.test(line)) {
            // Callers can update their path configuration in the same turn
            // as the completion request. Keep the captured text, but let a
            // new custom prefix participate before declining the request.
            await Promise.resolve();
            if (!isCurrent() || !lumine.config.get("fuzzy-files.pathCompletion.scopes")?.length)
              return [];
          }
        }
      }
      const provider = await this.loadProvider();
      if (!provider || !isCurrent()) return [];
      return provider.suggestionsForRequest(request, isCurrent, line);
    });
  }
};
