import { describe, expect, it } from "vitest";
import { MountedLayoutChain, type MountedChatWindow } from "./chatMountedWindow";
import { IndexedChatRowGeometry } from "./chatRowGeometry";

describe("mounted layout termination", () => {
  const geometry = () => new IndexedChatRowGeometry(Array(20).fill(100));
  const range = (start: number, end: number): MountedChatWindow => ({
    start, end, top: start * 100, bottom: (20 - end) * 100, total: 2000,
  });

  it("starts retaining the union on the return in an A-B-A candidate sequence", () => {
    const chain = new MountedLayoutChain();
    const rows = geometry();
    chain.grow(range(5, 10), rows);
    expect(chain.grow(range(3, 8), rows)).toMatchObject({ start: 3, end: 8 });
    expect(chain.grow(range(5, 10), rows)).toMatchObject({ start: 3, end: 10 });
    rows.update(0, 200);
    expect(chain.grow(range(6, 9), rows)).toMatchObject({ start: 3, end: 10, top: 400, total: 2100 });
    chain.reset();
    expect(chain.grow(range(6, 9), rows)).toMatchObject({ start: 6, end: 9 });
  });

  it("bounds height corrections after a measured height returns", () => {
    const chain = new MountedLayoutChain();
    expect(chain.acceptHeight("opaque-row", 200)).toBe(true);
    expect(chain.acceptHeight("opaque-row", 200)).toBe(true);
    expect(chain.acceptHeight("opaque-row", 100)).toBe(true);
    expect(chain.acceptHeight("opaque-row", 200)).toBe(true);
    expect(chain.acceptHeight("opaque-row", 100)).toBe(false);
    chain.reset();
    expect(chain.acceptHeight("opaque-row", 200)).toBe(true);
  });

  it("leaves a converging first mount unchanged before any return", () => {
    const chain = new MountedLayoutChain();
    const rows = geometry();
    for (const [start, end] of [[3, 12], [5, 11], [7, 10]]) {
      expect(chain.grow(range(start, end), rows)).toEqual(range(start, end));
      expect(chain.grow(range(start, end), rows)).toEqual(range(start, end));
    }
    for (const height of [200, 150, 100, 90]) expect(chain.acceptHeight("opaque-row", height)).toBe(true);
    expect(chain.deferred).toBe(false);
  });

  it("stops publications below React's depth limit and retains the committed picture", () => {
    const chain = new MountedLayoutChain();
    for (let index = 0; index < 12; index++) expect(chain.publish()).toBe(true);
    expect(chain.publish()).toBe(false);
    chain.freeze(range(5, 10));
    expect(chain.grow(range(0, 20), geometry())).toEqual(range(5, 10));
    expect(chain.acceptHeight("opaque-row", 100)).toBe(false);
    expect(chain.publish()).toBe(false);
    chain.reset();
    expect(chain.publish()).toBe(true);
  });

  it("leaves gesture ranges and measurements free while keeping the publication stop", () => {
    const chain = new MountedLayoutChain();
    chain.grow(range(3, 12), geometry());
    expect(chain.grow(range(7, 10), geometry(), true)).toEqual(range(7, 10));
    for (const height of [200, 100, 300, 100]) expect(chain.acceptHeight("opaque-row", height, true)).toBe(true);
    for (let index = 0; index < 12; index++) expect(chain.publish()).toBe(true);
    expect(chain.publish()).toBe(false);
    chain.freeze(range(7, 10));
    expect(chain.grow(range(0, 20), geometry(), true)).toEqual(range(7, 10));
    expect(chain.acceptHeight("opaque-row", 400, true)).toBe(false);
  });
});
