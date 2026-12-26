const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("fuzzy-files native file action boundaries", () => {
  let root, main, previousPaths, editors;
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    const openWindowResult = Promise.resolve();
    t.mock.method(lumine.application, "openWindow", () => openWindowResult);
    const shell = require("electron").shell;
    for (const method of ["openExternal", "openPath", "showItemInFolder"])
      if (!(typeof shell[method]?.mock?.callCount === "function"))
        t.mock.method(shell, method, async () => {});
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fuzzy-files-owned-actions-"));
    fs.writeFileSync(path.join(root, "source.txt"), "Owned source content");
    fs.symlinkSync(path.join(root, "source.txt"), path.join(root, "linked.txt"), "file");
    previousPaths = lumine.project.getPaths();
    lumine.project.setPaths([root]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    main.ensureFinder();
    editors = [];
  });
  afterEach(async () => {
    for (const editor of editors) editor.destroy();
    for (const editor of lumine.workspace.getTextEditors())
      if (editor.getPath()?.startsWith(root + path.sep)) editor.destroy();
    if (lumine.packages.isPackageActive("fuzzy-files"))
      await lumine.packages.deactivatePackage("fuzzy-files");
    if (lumine.packages.isPackageLoaded("fuzzy-files"))
      await lumine.packages.unloadPackage("fuzzy-files");
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const temporary = fs.realpathSync(os.tmpdir());
    const target = fs.realpathSync(root);
    const relative = path.relative(temporary, target);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Fixture cleanup escaped the private temporary directory.");
    fs.unlinkSync(path.join(target, "linked.txt"));
    fs.unlinkSync(path.join(target, "source.txt"));
    fs.rmdirSync(target);
    main = root = null;
  });
  async function selected(file) {
    const item = { id: file, aPath: file, fPath: path.basename(file) };
    await main.selectList.update({ items: [item] });
    main.selectList.selectItem(item);
    assert.equal(main.selectList.getSelectedItem(), item);
  }
  for (const [file, command] of [
    ["linked.txt", "open"],
    ["linked.txt", "split-right"],
    ["source.txt", "open"],
  ]) {
    it("reads the actual " + file + " target through " + command, async (t) => {
      await selected(path.join(root, file));
      const open = t.mock.method(lumine.workspace, "open");
      await main.selectList.runAction("fuzzy-files:" + command);
      assert.equal(open.mock.callCount(), 1);
      if (!open.mock.callCount()) return;
      const editor = await open.mock.calls.at(-1).result;
      editors.push(editor);
      assert.equal(editor.getText(), "Owned source content");
    });
  }
  it("reports a deleted indexed file and preserves its named Core editor", async (t) => {
    await selected(path.join(root, "source.txt"));
    fs.unlinkSync(path.join(root, "source.txt"));
    const open = t.mock.method(lumine.workspace, "open");
    const error = t.mock.method(lumine.notifications, "addError");
    await main.selectList.runAction("fuzzy-files:open");
    assert.ok(error.mock.callCount() > 0);
    assert.equal(open.mock.callCount(), 1);
    const editor = await open.mock.calls.at(-1).result;
    editors.push(editor);
    assert.equal(editor.getPath(), path.join(root, "source.txt"));
    assert.equal(editor.getText(), "");
    fs.writeFileSync(path.join(root, "source.txt"), "Owned source content");
  });
});
