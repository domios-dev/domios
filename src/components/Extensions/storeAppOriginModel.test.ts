import { describe, expect, it } from "vitest";
import {
  canDeleteStoreApp,
  canForkStoreApp,
  forkUpstreamUpdated,
  groupStoreAppsByOrigin,
  isBundledFork,
  storeAppOrigin,
} from "./storeAppOriginModel";
import type { StoreAppItem } from "./storeModel";

function app(patch: Partial<StoreAppItem> = {}): StoreAppItem {
  return {
    core: false,
    bundledByPlugin: null,
    bundledByTeam: null,
    source: { kind: "dir", path: "/data/apps/a" },
    ...patch,
  } as StoreAppItem;
}

describe("store app origin", () => {
  it("treats shipped sources as bundled and everything else as local", () => {
    expect(storeAppOrigin(app({ core: true }))).toBe("bundled");
    expect(storeAppOrigin(app({ bundledByPlugin: "p" }))).toBe("bundled");
    expect(storeAppOrigin(app({ source: { kind: "core", slug: "canvas" } }))).toBe("bundled");
    expect(storeAppOrigin(app({ source: { kind: "builtin", id: "x" } }))).toBe("bundled");
    expect(storeAppOrigin(app({ source: { kind: "surface", plugin_id: "p", surface_id: "s" } }))).toBe("bundled");
    expect(storeAppOrigin(app())).toBe("local");
    expect(storeAppOrigin(app({ source: { kind: "url", url: "http://127.0.0.1:1" } }))).toBe("local");
    expect(storeAppOrigin(app({ source: { kind: "backend" } }))).toBe("local");
    expect(storeAppOrigin(app({ bundledByTeam: "team" }))).toBe("local");
  });

  it("allows deleting only local apps that no Team bundle owns", () => {
    expect(canDeleteStoreApp(app())).toBe(true);
    expect(canDeleteStoreApp(app({ core: true }))).toBe(false);
    expect(canDeleteStoreApp(app({ bundledByPlugin: "p" }))).toBe(false);
    expect(canDeleteStoreApp(app({ bundledByTeam: "team" }))).toBe(false);
  });

  it("forks only saved core and plugin-bundled apps and unforks only the owner's fork", () => {
    const saved = { slug: "canvas" } as StoreAppItem["savedApp"];
    const fork = app({
      slug: "canvas",
      savedApp: { slug: "canvas", forked_from: { slug: "canvas", revision: 2, upstream_updated: true } } as StoreAppItem["savedApp"],
    });
    expect(canForkStoreApp(app({ slug: "canvas", core: true, savedApp: saved }))).toBe(true);
    expect(canForkStoreApp(app({ slug: "viewer", bundledByPlugin: "p", savedApp: saved }))).toBe(true);
    expect(canForkStoreApp(app({ slug: "notes", savedApp: saved }))).toBe(false);
    expect(canForkStoreApp(app({ slug: "terminal", core: true, savedApp: saved, source: { kind: "builtin", id: "t" } }))).toBe(false);
    expect(canForkStoreApp(app({ slug: "canvas", core: true, savedApp: null }))).toBe(false);
    expect(canForkStoreApp(fork)).toBe(false);

    expect(isBundledFork(fork)).toBe(true);
    expect(forkUpstreamUpdated(fork)).toBe(true);
    expect(canDeleteStoreApp(fork)).toBe(false);
    const copy = app({
      slug: "canvas-copy",
      savedApp: { slug: "canvas-copy", forked_from: { slug: "canvas", revision: 2, upstream_updated: true } } as StoreAppItem["savedApp"],
    });
    expect(isBundledFork(copy)).toBe(false);
    expect(forkUpstreamUpdated(copy)).toBe(false);
    expect(canDeleteStoreApp(copy)).toBe(true);
  });

  it("groups into non-empty sections and keeps the incoming order", () => {
    const a = app({ id: "a" });
    const b = app({ id: "b", core: true });
    const c = app({ id: "c" });
    expect(groupStoreAppsByOrigin([a, b, c]).map((s) => [s.origin, s.items.map((i) => i.id)])).toEqual([
      ["bundled", ["b"]],
      ["local", ["a", "c"]],
    ]);
    expect(groupStoreAppsByOrigin([a]).map((s) => s.origin)).toEqual(["local"]);
  });
});
