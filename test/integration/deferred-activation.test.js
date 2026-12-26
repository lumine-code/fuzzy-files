const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const PACKAGE_NAME = "fuzzy-files";
const PACKAGE_PATH = path.join(__dirname, "../..");

describe("fuzzy-files bootstrap activation", () => {
  let pack;
  let workspaceElement;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
  });

  it("activates its command facade before the finder is opened", () => {
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.notEqual(pack.mainModule, null);
    assert.equal(pack.mainActivated, true);
    assert.equal(pack.mainModule.selectListHost, null);
  });

  it("creates the finder when its command is used", async () => {
    await lumine.commands.dispatch(workspaceElement, "fuzzy-files:toggle");

    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(pack.mainActivated, true);
    assert.equal(pack.mainModule.selectListHost.isVisible(), true);
    pack.mainModule.selectListHost.hide();
  });
});
