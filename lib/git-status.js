const { CompositeDisposable, Disposable } = require("lumine");

// Each finder owns only its rendered labels. A status change leaves the shared
// file index, ranking, selection and match spans untouched.
module.exports = class GitStatus {
  rows = new Map();
  subscriptions = new Map();

  observe(label, filePath) {
    // SelectList replaces the two labels involved in a selection change
    // before retiring their predecessors. Neither path needs a new lookup.
    let row = this.rows.get(filePath);
    if (row) {
      row.label = label;
      if (row.status) label.classList.add(row.status);
      if (row.staged) label.classList.add("status-staged");
    } else {
      row = { label, staged: false };
      this.rows.set(filePath, row);
      this.scheduleUpdate();
    }
    return new Disposable(() => {
      if (row.label !== label) return;
      this.rows.delete(filePath);
      this.scheduleUpdate();
    });
  }

  setVisible(visible) {
    if (visible === Boolean(this.session)) return;
    if (visible) {
      this.session = new CompositeDisposable(
        lumine.repositories.onDidChange(this.scheduleUpdate),
        lumine.project.onDidAddBuffer(this.scheduleUpdate),
        lumine.workspace.onDidChangePaneItemURI?.(this.scheduleUpdate) ?? new Disposable(),
      );
      this.scheduleUpdate();
    } else {
      this.session.dispose();
      this.session = null;
      for (const subscription of this.subscriptions.values()) subscription.dispose();
      this.subscriptions.clear();
    }
  }

  // A render can replace every row. Reconcile once, keeping a single snapshot
  // subscription alive for each repository still represented in the results.
  scheduleUpdate = () => {
    if (!this.session || this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      if (this.session) this.update();
    });
  };

  update() {
    const active = new Set();
    const buffers = lumine.project.findBuffersForPaths(this.rows.keys());
    for (const [filePath, row] of this.rows) {
      const repository = lumine.repositories.getForPath(filePath);
      let summary;
      if (repository) {
        active.add(repository);
        if (!this.subscriptions.has(repository))
          this.subscriptions.set(
            repository,
            repository.onDidChangeStatusSnapshot(this.scheduleUpdate),
          );

        const fileState = this.observeBuffers(buffers.get(filePath), active);
        const snapshot = repository.getStatusSnapshot();
        // A hidden finder can reuse its labels, but must not keep an old
        // repository snapshot alive or miss edits made while it was closed.
        if (row.snapshot?.deref() === snapshot && row.fileState === fileState) continue;
        row.snapshot = new WeakRef(snapshot);
        row.fileState = fileState;
        summary = lumine.repositories.getBufferStatusSummary(filePath, { repository, fileState });
      } else {
        row.snapshot = null;
      }
      applyStatus(row, summary);
    }
    for (const [source, subscription] of this.subscriptions) {
      if (active.has(source)) continue;
      subscription.dispose();
      this.subscriptions.delete(source);
    }
  }

  // Independent buffers can share a path. Keep watching all of them even
  // when the first one is already modified.
  observeBuffers(buffers, active) {
    if (!buffers) return "unmodified";
    let modified = false;
    for (const buffer of buffers) {
      active.add(buffer);
      if (!this.subscriptions.has(buffer))
        this.subscriptions.set(
          buffer,
          new CompositeDisposable(
            buffer.onDidChangeFileState(this.scheduleUpdate),
            buffer.onDidChangePath(this.scheduleUpdate),
            buffer.onDidDestroy(this.scheduleUpdate),
          ),
        );
      const state = buffer.getFileState();
      if (state === "modified" || state === "conflicted") modified = true;
    }
    return modified ? "modified" : "unmodified";
  }

  dispose() {
    this.setVisible(false);
    this.rows.clear();
  }
};

function applyStatus(row, summary) {
  const status = summary?.status;
  const className = status && `status-${status}`;
  if (className !== row.status) {
    if (row.status) row.label.classList.remove(row.status);
    if (className) row.label.classList.add(className);
    row.status = className;
  }
  const staged = Boolean(
    summary?.staged && !summary.unstaged && (status === "added" || status === "modified"),
  );
  if (staged !== row.staged) row.label.classList.toggle("status-staged", staged);
  row.staged = staged;
}
