const { SourceRequest, waitWithSignal } = require("lumine");

// Each completion owns its document lifetime, including the lazy import and
// index preparation. Restoring the same grammar cannot revive an old request.
module.exports = async function pathRequest(provider, request, work) {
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
};
