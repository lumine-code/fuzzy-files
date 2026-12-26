const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("fuzzy-files native Launcher flow", () => {
  let main, chooser, host, scratch, selectedPath, background, pane;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "finder-opener-flow-")));
    selectedPath = path.join(scratch, "selected.txt");
    const backgroundPath = path.join(scratch, "background.txt");
    fs.writeFileSync(selectedPath, "first\nsecond\nthird\n");
    fs.writeFileSync(backgroundPath, "background\n");
    background = await lumine.workspace.open(backgroundPath, { opener: "text-editor" });
    pane = lumine.workspace.paneForItem(background);
    chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    const item = {
      id: selectedPath,
      aPath: selectedPath,
      pPath: scratch,
      fPath: "selected.txt",
      distance: 1,
    };
    const loadListSourceResult = { items: [item] };
    t.mock.method(main, "loadListSource", async () => loadListSourceResult);
    host = main.ensureFinder();
    await host.show();
    await host.getModel().setQuery("selected:2");
    t.mock.method(lumine.application, "openWindow", async () => {});
    const openEditorWindowFailure = new Error("No native test window requested");
    t.mock.method(lumine.workspace, "openEditorWindow", () =>
      Promise.reject(openEditorWindowFailure),
    );
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("launcher");
    await lumine.packages.deactivatePackage("fuzzy-files");
    await host.destroy();
    for (const editor of lumine.workspace.getTextEditors())
      if (editor.getPath()?.startsWith(scratch + path.sep)) editor.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Finder flow fixture escaped the private temporary directory");
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function openChooser() {
    const result = await host.getModel().runAction("fuzzy-files:choose-opener");
    assert.equal(result.status, "success");
    const record = chooser.pickers.get(lumine.workspace.getMainWindow());
    assert.equal(record.context.path, selectedPath);
    assert.equal(record.context.initialLine, 1);
    assert.equal(record.context.pane, pane);
    assert.equal(record.host.isVisible(), true);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Files", "Open"]);
    return record.host;
  }

  it("captures the chosen file and line while suspending the finder, then returns through the modal trail", async () => {
    const child = await openChooser();
    assert.equal(child.getModel().getSelectedItem().id, "text-editor");
    assert.equal(host.isVisible(), false);
    assert.equal(background.getText(), "background\n");
    assert.equal(lumine.workspace.popModal(), true);
    await child.destroy();

    assert.deepEqual(lumine.workspace.getModalTrail(), ["Files"]);
    assert.equal(host.isVisible(), true);
    assert.equal(host.getModel().getQuery(), "selected:2");
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(lumine.workspace.openEditorWindow.mock.callCount(), 0);
  });

  it("opens the explicit file in the original pane at the captured query line", async () => {
    const child = await openChooser();
    const result = await child.getModel().confirmSelection();

    assert.equal(result.status, "success");
    const editor = pane.getItems().find((item) => item.getPath?.() === selectedPath);
    assert.equal(editor.getText(), "first\nsecond\nthird\n");
    assert.equal(editor.getCursorBufferPosition().row, 1);
    assert.equal(background.getText(), "background\n");
    assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    assert.equal(lumine.workspace.openEditorWindow.mock.callCount(), 0);
    assert.equal(child.isDestroyed(), true);
  });
});
