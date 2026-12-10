import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeSurfaceSyncEntry } from "./nativeSurfaceModel";

const ipc = vi.hoisted(() => ({
  mountNativeSurface: vi.fn<(params: { key: string }) => Promise<void>>(),
  unmountNativeSurface: vi.fn<(key: string) => Promise<void>>(() => Promise.resolve()),
  syncNativeSurfaces: vi.fn<(entries: readonly NativeSurfaceSyncEntry[]) => Promise<void>>(() => Promise.resolve()),
}));
vi.mock("./nativeSurfaceIpc", () => ipc);

import { NativeSurfaceCoordinator } from "./nativeSurfaceCoordinator";

const KEY = "self:probe";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function slotIn(root: HTMLElement): HTMLElement {
  const slot = document.createElement("div");
  slot.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 200, right: 310, bottom: 220, x: 10, y: 20, toJSON: () => ({}) }) as DOMRect;
  root.appendChild(slot);
  return slot;
}

function registration(slot: HTMLElement) {
  return {
    key: KEY,
    slot,
    getChrome: () => null,
    getZ: () => 1,
    isVisible: () => true,
    hasHostCover: () => false,
    captureSnapshot: () => Promise.resolve(),
    dropSnapshot: () => undefined,
    onPresentation: () => undefined,
    onLiveApplied: () => undefined,
    onMountError: vi.fn<(message: string) => void>(),
  };
}

async function settle(coordinator: NativeSurfaceCoordinator): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    coordinator.flushBeforePaint();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function syncedKeys(): string[] {
  return ipc.syncNativeSurfaces.mock.calls.flatMap(([entries]) => entries.map((entry) => entry.key));
}

describe("native surface mounts across a remount", () => {
  let root: HTMLElement;
  let coordinator: NativeSurfaceCoordinator;
  let first: ReturnType<typeof deferred>;
  let second: ReturnType<typeof deferred>;
  let reRegistered: ReturnType<typeof registration>;

  beforeEach(async () => {
    vi.clearAllMocks();
    root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    first = deferred();
    second = deferred();
    ipc.mountNativeSurface.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    coordinator = new NativeSurfaceCoordinator();

    const firstSlot = slotIn(root);
    coordinator.register(registration(firstSlot), { key: KEY, appId: "probe", backgroundColor: "#000" });
    await settle(coordinator);
    coordinator.unregister(KEY, firstSlot);
    await settle(coordinator);
    reRegistered = registration(slotIn(root));
    coordinator.register(reRegistered, { key: KEY, appId: "probe", backgroundColor: "#000" });
    await settle(coordinator);
    expect(ipc.unmountNativeSurface).toHaveBeenCalledWith(KEY);
    expect(ipc.mountNativeSurface).toHaveBeenCalledTimes(2);
  });

  afterEach(() => root.remove());

  it("a stale mount's success never places the newer webview before it exists", async () => {
    first.resolve();
    await settle(coordinator);
    expect(syncedKeys()).not.toContain(KEY);

    second.resolve();
    await settle(coordinator);
    expect(syncedKeys()).toContain(KEY);
  });

  it("a stale mount's failure never fails the newer mount", async () => {
    first.reject(new Error("first webview failed"));
    await settle(coordinator);
    expect(reRegistered.onMountError).not.toHaveBeenCalled();

    second.resolve();
    await settle(coordinator);
    expect(syncedKeys()).toContain(KEY);
  });
});
