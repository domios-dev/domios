import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { BrowserRuntimeInstallEvent, NeedsBrowser } from "../../lib/browserRuntime";
import { BROWSER_SURFACE_CHROME, BROWSER_SURFACE_TITLE } from "./browserChrome";
import { createFakeStreamTransport } from "./fakeStreamTransport.testdata";
import { StreamSurfaceView } from "./StreamSurfaceView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rail = vi.hoisted(() => ({
  handler: null as ((event: BrowserRuntimeInstallEvent) => void) | null,
  finish: null as ((value: { operation_id: string }) => void) | null,
  choices: [] as string[],
}));
vi.mock("../../lib/browserRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/browserRuntime")>()),
  onBrowserInstall: async (handler: (event: BrowserRuntimeInstallEvent) => void) => { rail.handler = handler; return () => { rail.handler = null; }; },
  startBrowserInstall: () => new Promise((resolve) => { rail.finish = resolve; }),
  recheckBrowserRuntime: async () => undefined,
  readBrowserRuntime: async () => ({}),
  cancelBrowserInstall: async () => ({ cancelled: true }),
  chooseBrowser: async (choice: string) => { rail.choices.push(choice); return undefined; },
}));

const { useBrowserInstall } = await import("./BrowserNeededCard");

const missing: NeedsBrowser = { reason: "missing", installSupported: true };

afterEach(() => { document.body.innerHTML = ""; rail.handler = null; rail.finish = null; rail.choices = []; });

it("keeps a completion that lands before the install request answers, then leaves once the surface stops asking", async () => {
  let gate!: ReturnType<typeof useBrowserInstall>;
  function Probe({ needs }: { needs: NeedsBrowser | null }) { gate = useBrowserInstall(needs); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe needs={missing} />));
  expect(gate.view).toEqual({ kind: "needed" });

  await act(async () => gate.install());
  await act(async () => rail.handler?.({ operation_id: "op-1", phase: "completed", version: "131.0" }));
  expect(gate.view?.kind).toBe("installing");
  await act(async () => rail.finish?.({ operation_id: "op-1" }));
  expect(gate.view).toEqual({ kind: "starting" });

  await act(async () => root.render(<Probe needs={null} />));
  expect(gate.view).toBeNull();
  await act(async () => root.unmount());
});

it("shows its own failure in plain words, and a vanished custom path can go back to Automatic", async () => {
  let gate!: ReturnType<typeof useBrowserInstall>;
  function Probe() { gate = useBrowserInstall({ reason: "custom_path_missing", installSupported: true, customPath: "D:/x/chrome.exe" }); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  await act(async () => gate.install());
  await act(async () => rail.finish?.({ operation_id: "op-2" }));
  await act(async () => rail.handler?.({ operation_id: "elsewhere", phase: "failed", error: "not mine" }));
  expect(gate.view?.kind).toBe("installing");
  await act(async () => rail.handler?.({ operation_id: "op-2", phase: "failed", error: "This computer looks offline" }));
  expect(gate.view).toEqual({ kind: "failed", reason: "This computer looks offline", detail: undefined });
  await act(async () => gate.useAutomatic());
  expect(rail.choices).toEqual(["auto"]);
  await act(async () => root.unmount());
});

it("drops a failed card once the page comes up after a recheck or another choice, and starts fresh next time", async () => {
  let gate!: ReturnType<typeof useBrowserInstall>;
  function Probe({ needs }: { needs: NeedsBrowser | null }) { gate = useBrowserInstall(needs); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe needs={missing} />));
  await act(async () => gate.install());
  await act(async () => rail.finish?.({ operation_id: "op-3" }));
  await act(async () => rail.handler?.({ operation_id: "op-3", phase: "failed", error: "Download failed" }));
  expect(gate.view?.kind).toBe("failed");

  // The owner installs Chrome by hand (or picks Automatic) and checks again: the surface stops asking.
  await act(async () => gate.recheck());
  await act(async () => root.render(<Probe needs={null} />));
  expect(gate.view).toBeNull();

  // A later missing browser shows the plain offer again, not the old failure.
  await act(async () => root.render(<Probe needs={missing} />));
  expect(gate.view).toEqual({ kind: "needed" });
  await act(async () => root.unmount());
});

it("shows nothing for a surface that never asked", async () => {
  let gate!: ReturnType<typeof useBrowserInstall>;
  function Probe() { gate = useBrowserInstall(null); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  expect(gate.view).toBeNull();
  await act(async () => root.unmount());
});

it("gives back control when the install card replaces the page and retains recovery updates", async () => {
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 480));
  const fake = createFakeStreamTransport();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const props = { transport: fake.transport, chrome: BROWSER_SURFACE_CHROME, surfaceTitle: BROWSER_SURFACE_TITLE, initialState: { owner: "Jev" } };
  try {
    await act(async () => root.render(<StreamSurfaceView {...props} visible />));
    expect(fake.connected()).toBe(true);
    await act(async () => fake.emitOpen());
    await act(async () => host.querySelector("canvas")!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true })));
    await act(async () => fake.emitState({ owner: "Jev", viewportOwner: fake.viewer() }));
    const lease = fake.callsTo("input")[0]?.args.lease;
    expect(lease).toBeDefined();

    await act(async () => fake.emitState({ owner: "Jev", viewportOwner: fake.viewer(), needsBrowser: missing }));
    expect(host.querySelector('[data-testid="browser-runtime-card"]')).not.toBeNull();
    expect(host.querySelector("canvas")).toBeNull();
    expect(fake.callsTo("control.release").map((call) => call.args.lease)).toEqual([lease]);
    expect(fake.connected()).toBe(true);

    await act(async () => root.render(<StreamSurfaceView {...props} visible={false} />));
    expect(fake.connected()).toBe(false);
    await act(async () => root.render(<StreamSurfaceView {...props} visible />));
    expect(fake.connected()).toBe(true);
    await act(async () => fake.emitState({ owner: "Jev" }));
    expect(host.querySelector('[data-testid="browser-runtime-card"]')).toBeNull();
    expect(host.querySelector("canvas")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    bounds.mockRestore();
  }
});

it("subscribes for recovery when the first state already needs a browser", async () => {
  const fake = createFakeStreamTransport();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StreamSurfaceView transport={fake.transport} chrome={BROWSER_SURFACE_CHROME} surfaceTitle={BROWSER_SURFACE_TITLE} initialState={{ owner: "Jev", needsBrowser: missing }} />));
    expect(host.querySelector('[data-testid="browser-runtime-card"]')).not.toBeNull();
    expect(fake.connected()).toBe(true);
    await act(async () => fake.emitState({ owner: "Jev" }));
    expect(host.querySelector("canvas")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
