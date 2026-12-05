import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AppRuntimeInstallEvent } from "../../lib/appRuntimeInstall";
import type { AppBackendRuntimeInfo } from "../../lib/workspaceAppsTypes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rail = vi.hoisted(() => ({ handler: null as ((event: AppRuntimeInstallEvent) => void) | null, finish: null as ((value: { operation_id: string }) => void) | null }));
vi.mock("../../lib/appRuntimeInstall", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/appRuntimeInstall")>()),
  onAppRuntimeInstall: async (handler: (event: AppRuntimeInstallEvent) => void) => { rail.handler = handler; return () => { rail.handler = null; }; },
  startAppRuntimeInstall: () => new Promise((resolve) => { rail.finish = resolve; }),
  recheckAppRuntime: async () => undefined,
}));

const { useAppRuntimeInstall } = await import("./AppRuntimeNeededCard");

const needsNode: AppBackendRuntimeInfo = { status: "needs_runtime", requirement: { runtime: "node", min_version: "22.14.0", found_version: null, install_supported: true } };

afterEach(() => { document.body.innerHTML = ""; rail.handler = null; rail.finish = null; });

it("keeps a completion that arrives before the install request answers, and starts the studio", async () => {
  let gate!: ReturnType<typeof useAppRuntimeInstall>;
  function Probe({ runtime }: { runtime: AppBackendRuntimeInfo }) { gate = useAppRuntimeInstall("studio", runtime); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe runtime={needsNode} />));
  expect(gate.view).toEqual({ kind: "needed" });

  await act(async () => gate.install());
  expect(gate.view?.kind).toBe("installing");
  // The installer finishes before the POST resolves.
  await act(async () => rail.handler?.({ operation_id: "op-1", runtime: "node", phase: "completed", version: "22.14.0" }));
  expect(gate.view?.kind).toBe("installing");
  await act(async () => rail.finish?.({ operation_id: "op-1" }));
  expect(gate.view).toEqual({ kind: "starting" });

  // The backend comes up: the card stays as "starting", then leaves once it runs.
  await act(async () => root.render(<Probe runtime={{ status: "starting" }} />));
  expect(gate.view).toEqual({ kind: "starting" });
  await act(async () => root.render(<Probe runtime={{ status: "running", port: 4100 }} />));
  expect(gate.view).toBeNull();
  await act(async () => root.unmount());
});

it("ignores another operation's events and shows a plain-language failure for its own", async () => {
  let gate!: ReturnType<typeof useAppRuntimeInstall>;
  function Probe() { gate = useAppRuntimeInstall("studio", needsNode); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  await act(async () => gate.install());
  await act(async () => rail.finish?.({ operation_id: "op-2" }));
  await act(async () => rail.handler?.({ operation_id: "other", runtime: "node", phase: "failed", error: "not mine" }));
  expect(gate.view?.kind).toBe("installing");
  await act(async () => rail.handler?.({ operation_id: "op-2", runtime: "node", phase: "failed", error: "No internet connection" }));
  expect(gate.view).toEqual({ kind: "failed", reason: "No internet connection", detail: undefined });
  await act(async () => root.unmount());
});
