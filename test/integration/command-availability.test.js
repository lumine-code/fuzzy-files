const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("fuzzy-files captured editor availability", () => {
  let main, editor, window;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    editor = lumine.workspace.buildTextEditor();
    window = {};
    main.finders.set(window, { opening: { editor } });
  });
  afterEach(() => {
    main.finders.delete(window);
    editor.destroy();
  });
  it("keeps source editor checks cached and distinguishes readonly copy from insertion", (t) => {
    const ensure = t.mock.method(main, "ensureFinder", () => {
        throw new Error("query ensured UI");
      }),
      commands = main.listCommands(window);
    assert.equal(commands["fuzzy-files:insert-absolute-path"].isAvailable({}), true);
    editor.setReadOnly(true);
    assert.equal(commands["fuzzy-files:insert-absolute-path"].isAvailable({}), false);
    assert.equal(commands["fuzzy-files:copy-relative-path"].isAvailable({}), true);
    main.finders.get(window).opening.editor = null;
    assert.equal(commands["fuzzy-files:copy-relative-path"].isAvailable({}), false);
    assert.equal(ensure.mock.callCount(), 0);
  });
});
