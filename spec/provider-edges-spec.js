const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("fuzzy-files file action provider ownership", () => {
  const directory = path.join(__dirname, "fixtures", "tests");
  const aPath = path.join(directory, "test-file.js");
  let leases, model;

  beforeEach(async () => {
    jasmine.useRealClock();
    leases = new CompositeDisposable();
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  function externalProvider() {
    return {
      openExternal: jasmine.createSpy("open externally").and.resolveTo(),
      showInFolder: jasmine.createSpy("show in folder").and.resolveTo(),
    };
  }

  it("ignores modifier leases and invalidations from a retired activation", async () => {
    const previous = lumine.packages.getActivePackage("fuzzy-files").mainModule;
    const service = previous.provideFuzzyFilesScoreModifier();
    const score = (value) => value;
    const stale = service.add(score);
    await lumine.packages.deactivatePackage("fuzzy-files");
    const current = (await lumine.packages.activatePackage("fuzzy-files")).mainModule;
    expect(current.scoreModifiers).not.toContain(score);
    const currentLease = current.provideFuzzyFilesScoreModifier().add(score);
    leases.add(currentLease);
    const refresh = spyOn(current, "refreshScoreModifiers").and.resolveTo();
    stale.dispose();
    await service.invalidate(score);
    const late = (value) => value + 1;
    leases.add(service.add(late));
    expect(refresh).not.toHaveBeenCalled();
    expect(current.scoreModifiers).toContain(score);
    expect(current.scoreModifiers).not.toContain(late);
  });

  it("keeps the newest external provider and falls back through live registrations", async () => {
    const { shell } = require("electron");
    const nativeOpen = spyOn(shell, "openPath").and.resolveTo("");
    const nativeReveal = spyOn(shell, "showItemInFolder").and.stub();
    const previous = externalProvider();
    const current = externalProvider();
    const stale = provide("open-external", previous);
    const previousLease = provide("open-external", previous);
    const currentLease = provide("open-external", current);

    stale.dispose();
    await run("open-external");
    await run("show-in-folder");
    expect(current.openExternal).toHaveBeenCalledOnceWith(aPath);
    expect(current.showInFolder).toHaveBeenCalledOnceWith(aPath);
    expect(previous.openExternal).not.toHaveBeenCalled();
    expect(previous.showInFolder).not.toHaveBeenCalled();

    currentLease.dispose();
    await run("open-external");
    await run("show-in-folder");
    expect(previous.openExternal).toHaveBeenCalledOnceWith(aPath);
    expect(previous.showInFolder).toHaveBeenCalledOnceWith(aPath);
    expect(nativeOpen).not.toHaveBeenCalled();
    expect(nativeReveal).not.toHaveBeenCalled();

    previousLease.dispose();
    await run("open-external");
    await run("show-in-folder");
    expect(nativeOpen).toHaveBeenCalledOnceWith(aPath);
    expect(nativeReveal).toHaveBeenCalledOnceWith(aPath);
  });

  it("keeps the newest tree provider and falls back through live registrations", async () => {
    const previous = { revealPath: jasmine.createSpy("previous reveal").and.resolveTo() };
    const current = { revealPath: jasmine.createSpy("current reveal").and.resolveTo() };
    const stale = provide("tree-view.selection", previous);
    const previousLease = provide("tree-view.selection", previous);
    const currentLease = provide("tree-view.selection", current);
    const warning = spyOn(lumine.notifications, "addWarning");

    stale.dispose();
    await run("reveal-in-tree-view");
    expect(current.revealPath).toHaveBeenCalledOnceWith(aPath, { show: true });
    expect(previous.revealPath).not.toHaveBeenCalled();

    currentLease.dispose();
    await run("reveal-in-tree-view");
    expect(previous.revealPath).toHaveBeenCalledOnceWith(aPath, { show: true });
    expect(warning).not.toHaveBeenCalled();

    previousLease.dispose();
    await run("reveal-in-tree-view");
    expect(warning).toHaveBeenCalledOnceWith("tree-view service not available", {
      detail: "The tree-view package is required for reveal in tree view",
    });
  });
});
