const { SourceRequest, waitWithSignal } = require("lumine");

// A live SourceRequest keeps the text current across the first import. Check
// the budget again on delivery because the setting can change in the meantime.
function lineForRequest({ editor, bufferPosition }, captured) {
  const configured = lumine.config.get("fuzzy-files.pathCompletion.maximumContextLength");
  const limit = Math.min(
    require("node:buffer").constants.MAX_STRING_LENGTH,
    Number.isSafeInteger(configured) && configured > 0 ? configured : 65536,
  );
  if (bufferPosition.column > limit) return null;
  return captured ?? editor.getTextInRange([[bufferPosition.row, 0], bufferPosition]);
}

// Each completion owns its document lifetime, including the lazy import and
// index preparation. Restoring the same grammar cannot revive an old request.
async function pathRequest(provider, request, work) {
  const { editor, signal } = request;
  if (!provider.enabled || signal?.aborted || editor.isDestroyed()) return [];
  if (editor.getGrammar() === lumine.grammars.nullGrammar) return [];
  const source = new SourceRequest(editor, provider.source.disposables);
  const lifetime = signal ? AbortSignal.any([source.signal, signal]) : source.signal;
  const current = () => !lifetime.aborted && provider.enabled && source.current();
  try {
    if (lifetime.aborted) return [];
    const result = await waitWithSignal(work(current), lifetime, () => []);
    return current() ? result : [];
  } catch (error) {
    if (current()) throw error;
    return [];
  } finally {
    source.dispose();
  }
}

module.exports = { pathRequest, lineForRequest };
