const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("fuzzy-files file action provider ownership", () => {
  const directory = path.join(__dirname, "../../spec", "fixtures", "tests");
  const aPath = path.join(directory, "test-file.js");
  let leases, model;

  beforeEach(async () => {
    leases = new CompositeDisposable();
    globalThis.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("fuzzy-files");
    model = pack.mainModule.ensureFinder().getModel();
  });

  afterEach(async () => {
    leases.dispose();
    await lumine.packages.deactivatePackage("fuzzy-files");
  });

  function provide(name, service) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", service);
    leases.add(lease);
    return lease;
  }

  async function run(action) {
    const item = { id: aPath, aPath, pPath: directory, fPath: path.basename(aPath), distance: 1 };
    await model.update({ items: [item] });
    await model.selectItem(item);
    await model.runAction(`fuzzy-files:${action}`);
  }

  function externalProvider(t) {
    return {
      openExternal: t.mock.fn(async () => {}),
      showInFolder: t.mock.fn(async () => {}),
    };
  }

  it("ignores modifier leases and invalidations from a retired activation", async (t) => {
    const previous = lumine.packages.getActivePackage("fuzzy-files").mainModule;
    const service = previous.provideFuzzyFilesScoreModifier();
    const score = (value) => value;
    const stale = service.add(score);
    await lumine.packages.deactivatePackage("fuzzy-files");
    const current = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    assert.ok(!current.scoreModifiers.includes(score));
    const currentLease = current.provideFuzzyFilesScoreModifier().add(score);
    leases.add(currentLease);
    const refresh = t.mock.method(current, "refreshScoreModifiers", async () => {});
    stale.dispose();
    await service.invalidate(score);
    const late = (value) => value + 1;
    leases.add(service.add(late));
    assert.equal(refresh.mock.callCount(), 0);
    assert.ok(current.scoreModifiers.includes(score));
    assert.ok(!current.scoreModifiers.includes(late));
  });

  it("keeps the newest external provider and falls back through live registrations", async (t) => {
    const { shell } = require("electron");
    const nativeOpen = t.mock.method(shell, "openPath", async () => "");
    const nativeReveal = t.mock.method(shell, "showItemInFolder", () => {});
    const previous = externalProvider(t);
    const current = externalProvider(t);
    const stale = provide("open-external", previous);
    const previousLease = provide("open-external", previous);
    const currentLease = provide("open-external", current);

    stale.dispose();
    await run("open-external");
    await run("show-in-folder");
    assert.deepEqual(
      current.openExternal.mock.calls.map((call) => call.arguments),
      [[aPath]],
    );
    assert.deepEqual(
      current.showInFolder.mock.calls.map((call) => call.arguments),
      [[aPath]],
    );
    assert.equal(previous.openExternal.mock.callCount(), 0);
    assert.equal(previous.showInFolder.mock.callCount(), 0);

    currentLease.dispose();
    await run("open-external");
    await run("show-in-folder");
    assert.deepEqual(
      previous.openExternal.mock.calls.map((call) => call.arguments),
      [[aPath]],
    );
    assert.deepEqual(
      previous.showInFolder.mock.calls.map((call) => call.arguments),
      [[aPath]],
    );
    assert.equal(nativeOpen.mock.callCount(), 0);
    assert.equal(nativeReveal.mock.callCount(), 0);

    previousLease.dispose();
    await run("open-external");
    await run("show-in-folder");
    assert.deepEqual(
      nativeOpen.mock.calls.map((call) => call.arguments),
      [[aPath]],
    );
    assert.deepEqual(
      nativeReveal.mock.calls.map((call) => call.arguments),
      [[aPath]],
    );
  });

  it("keeps the newest tree provider and falls back through live registrations", async (t) => {
    const previous = { revealPath: t.mock.fn(async () => {}) };
    const current = { revealPath: t.mock.fn(async () => {}) };
    const stale = provide("tree-view.selection", previous);
    const previousLease = provide("tree-view.selection", previous);
    const currentLease = provide("tree-view.selection", current);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});

    stale.dispose();
    await run("reveal-in-tree-view");
    assert.deepEqual(
      current.revealPath.mock.calls.map((call) => call.arguments),
      [[aPath, { show: true }]],
    );
    assert.equal(previous.revealPath.mock.callCount(), 0);

    currentLease.dispose();
    await run("reveal-in-tree-view");
    assert.deepEqual(
      previous.revealPath.mock.calls.map((call) => call.arguments),
      [[aPath, { show: true }]],
    );
    assert.equal(warning.mock.callCount(), 0);

    previousLease.dispose();
    await run("reveal-in-tree-view");
    assert.deepEqual(
      warning.mock.calls.map((call) => call.arguments),
      [
        [
          "tree-view service not available",
          {
            detail: "The tree-view package is required for reveal in tree view",
          },
        ],
      ],
    );
  });
});
