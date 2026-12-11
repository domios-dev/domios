import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AppConfig } from "../../lib/types";
import { invoke } from "../../lib/bridge";
import { applyCloudAvailability } from "../../lib/cloudMachines/availability";
import { __setCloudMachinesUiEnabledForTest } from "../../lib/cloudMachines/featureFlag";
import { MeshPanel } from "./MeshPanel";
import { webUiSnapshot } from "./webUiFixture.testdata";
import { GeneralInventorySections } from "../Sidebar/GeneralInventory";
import { daemon, schedule, shell, tabs, teams, workspaces } from "../General/generalOverview.testdata";
import type { MeshDataResult, PeerStatus } from "./useMeshData";
import { ServiceDrawer } from "./ServiceDrawer";
import { accountCanvas } from "./accountCanvas";
import type { CanvasAccount } from "./MeshCanvas";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { AccountMeshClientProvider } from "./accountMeshClient";
import { FakeAccountMeshClient, snapshot } from "./accountMachines.testdata";
import type { AccountPresence } from "./accountMachines";

const inventory: MeshDataResult = {
  thisMachine: { name: "Local", ip: "127.0.0.1" },
  services: [daemon, schedule],
  peers: [{ instance_id: "remote", name: "Remote machine", ip: "100.64.0.1", api_port: 7686, online: false, access_level: "full", last_seen: null, relay_protocol_version: 2 }],
  loading: false, error: "inventory request failed", loaded: true, refresh: () => {},
};
let meshData = inventory;
let presence: AccountPresence = "signed_in";
let registryOnlyMachine = false;
const refreshKeys: number[] = [];
const registryRefreshKeys: number[] = [];
const bridgeCommands: string[] = [];
const meshListeners = new Set<() => void>();

vi.mock("./useMeshData", () => ({ useMeshData: (refreshKey: number) => { refreshKeys.push(refreshKey); return meshData; } }));
vi.mock("../Jobs/JobsView", () => ({ JobsView: () => <section aria-label="Jobs" /> }));
vi.mock("./useCanvasAccount", () => ({ useCanvasAccount: (peers: readonly PeerStatus[], _changed: unknown, key: number): CanvasAccount => {
  registryRefreshKeys.push(key);
  return {
    canvas: accountCanvas({
      view: { kind: "account", reauthRequired: false, self: null, saved: [], notes: [], machines: [...peers.map(peer => ({
        key: peer.instance_id, name: peer.name, status: "linked", detail: "Connected", online: peer.online,
        target: null, controls: { revoke: null }, pairInstanceId: peer.instance_id, lastSeenAt: null,
      } as const)), ...(registryOnlyMachine ? [{
        key: "registry-only", name: "Registry only", status: "signed_out" as const, detail: "Signed out", online: false,
        target: null, controls: { revoke: null }, pairInstanceId: null, lastSeenAt: null,
      }] : [])] },
      peers, loadFailed: false, listFailed: false, failures: new Map(),
    }),
    now: 0, busy: null, signingIn: false,
    actions: { onPlans: () => {}, onDismiss: () => {} },
    onSignIn: () => {}, onRetry: () => {},
  };
} }));
vi.mock("./useMeshAccount", () => ({ useMeshAccount: () => ({ presence, signIn: async () => {}, signingIn: false }) }));
vi.mock("./useCanvasTailscale", () => ({ useCanvasTailscale: () => undefined }));
vi.mock("../../lib/bridge", async (original) => ({
  ...await original<typeof import("../../lib/bridge")>(),
  invoke: vi.fn(async (command: string) => { bridgeCommands.push(command); return command === "get_serve_status"
    ? { installed: true, active: true, snapshot: webUiSnapshot("ready") }
    : { api_port: 7686, local_ip: "192.168.1.2", web_listener: "100.64.1.2:7686" }; }),
  listen: async (event: string, callback: () => void) => {
    if (event === "mesh-state-changed") meshListeners.add(callback);
    return () => { meshListeners.delete(callback); };
  },
}));
vi.mock("qrcode", () => ({ default: { toDataURL: async () => "data:image/png;base64,fixture" } }));
vi.mock("@codeterm/canvas-camera", async (original) => ({
  ...await original<typeof import("@codeterm/canvas-camera")>(),
  formatLayerTransform: () => "",
  useCanvasViewport: () => ({ containerRef: { current: null }, layerRef: { current: null }, transform: { x: 0, y: 0, scale: 1 }, handlers: {}, transformRef: { current: { x: 0, y: 0, scale: 1 } }, setTransform: () => {}, fitToView: () => {}, zoomBy: () => {} }),
}));

it("opens Activity on request and can return directly to machine creation in Inventory", async () => {
  __setCloudMachinesUiEnabledForTest(true);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  const actions = { upsertToast: vi.fn() } as unknown as MultiplexerActionsContextType;
  const client = new FakeAccountMeshClient(snapshot());
  const onCloudTopUpOpened = vi.fn();
  const navigate = (tab: "activity" | "inventory", cloudTopUp = false) => act(async () => {
    root.render(
      <MultiplexerActionsContext.Provider value={actions}>
        <AccountMeshClientProvider value={client}>
          <MeshPanel
            api={config.api}
            config={config}
            onConfigUpdate={async () => {}}
            onClose={() => {}}
            tabRequest={{ tab, cloudTopUp, newMachine: tab === "inventory", seq: 4 }}
            onCloudTopUpOpened={onCloudTopUpOpened}
          />
        </AccountMeshClientProvider>
      </MultiplexerActionsContext.Provider>,
    );
  });
  try {
    await navigate("activity");
    expect(host.querySelector('[aria-label="Mesh UI"]')).toBeNull();
    expect(client.enrollCalls).toBe(0);
    expect(client.listCalls).toBe(0);
    await navigate("inventory");
    expect(host.querySelector('[aria-label="Mesh UI"]')).not.toBeNull();
    const slot = host.querySelector('[aria-label="New machine"]');
    expect(slot?.querySelectorAll('[role="radio"]')).toHaveLength(1);
    await navigate("inventory", true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onCloudTopUpOpened).not.toHaveBeenCalled();
    await act(async () => applyCloudAvailability(true));
    expect(slot?.querySelectorAll('[role="radio"]')).toHaveLength(2);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Top up cloud hours");
    expect(onCloudTopUpOpened).toHaveBeenCalledExactlyOnceWith(4);
  } finally {
    await act(async () => root.unmount());
    applyCloudAvailability(false);
    __setCloudMachinesUiEnabledForTest(null);
    host.remove();
  }
});

it("wires the toolbar Refresh to the account registry as well as inventory", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  try {
    await act(async () => root.render(<MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => {}} />));
    const inventoryKey = refreshKeys[refreshKeys.length - 1];
    const registryKey = registryRefreshKeys[registryRefreshKeys.length - 1];
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="Refresh"]')!.click());
    expect(refreshKeys[refreshKeys.length - 1]).toBe(inventoryKey + 1);
    expect(registryRefreshKeys[registryRefreshKeys.length - 1]).toBe(registryKey + 1);
    const serveLoads = bridgeCommands.filter(command => command === "get_serve_status").length;
    const networkLoads = bridgeCommands.filter(command => command === "get_network_info").length;
    await act(async () => { for (const listener of meshListeners) listener(); });
    expect(bridgeCommands.filter(command => command === "get_serve_status").length).toBe(serveLoads + 1);
    expect(bridgeCommands.filter(command => command === "get_network_info").length).toBe(networkLoads + 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows the inventory as unavailable instead of an empty graph when the first load fails", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  meshData = {
    thisMachine: { name: "this", ip: "127.0.0.1" }, services: [], peers: [],
    loading: false, error: "request timed out", loaded: false, refresh: () => {},
  };
  try {
    await act(async () => root.render(<MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => {}} />));
    const view = host.querySelector('section[aria-label="Mesh inventory"]');
    expect(view?.textContent).toContain("Mesh data is unavailable.");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Mesh data is unavailable.");
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"]')).toBeNull();
    expect(host.textContent).not.toContain("0 machines");
    expect(host.textContent).not.toContain("127.0.0.1");

    const before = refreshKeys[refreshKeys.length - 1];
    const retry = Array.from(view!.querySelectorAll("button")).find((button) => button.textContent?.includes("Retry"));
    await act(async () => retry!.click());
    expect(refreshKeys[refreshKeys.length - 1]).toBe(before + 1);

    meshData = { ...inventory, error: null };
    await act(async () => retry!.click());
    expect(host.querySelector('section[aria-label="Mesh inventory"]')).toBeNull();
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"]')).not.toBeNull();
    expect(host.textContent).toContain("2 machines");
  } finally {
    meshData = inventory;
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows a disabled mesh as off with a turn-on action instead of a retryable failure", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: false } } as AppConfig;
  const updateConfig = vi.fn(async () => {});
  let publishConfig: (next: AppConfig) => void = () => {};
  function Harness() {
    const [current, setConfig] = useState(config);
    publishConfig = setConfig;
    return <MeshPanel api={current.api} config={current} onConfigUpdate={updateConfig} onClose={() => {}} />;
  }
  meshData = {
    thisMachine: { name: "this", ip: "127.0.0.1" }, services: [], peers: [],
    loading: false, error: "service unavailable", loaded: false, refresh: () => {},
  };
  try {
    await act(async () => root.render(<Harness />));
    const view = host.querySelector('section[aria-label="Mesh inventory"]');
    const buttons = Array.from(view!.querySelectorAll("button"));
    expect(buttons.some((button) => button.textContent?.includes("Retry"))).toBe(false);
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"]')).toBeNull();
    const turnOn = buttons.find((button) => button.textContent?.trim() === "Turn on Mesh");
    expect(turnOn).toBeDefined();
    vi.mocked(invoke).mockImplementationOnce(async (command, args) => {
      expect(command).toBe("mesh_set_enabled");
      expect(args).toEqual({ enabled: true });
      meshData = { ...inventory, error: null };
      publishConfig({ ...config, mesh: { ...config.mesh, enabled: true } });
    });
    await act(async () => turnOn!.click());
    expect(invoke).toHaveBeenCalledWith("mesh_set_enabled", { enabled: true });
    expect(updateConfig).not.toHaveBeenCalled();
    expect(host.querySelector('section[aria-label="Mesh inventory"]')).toBeNull();
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"]')).not.toBeNull();
  } finally {
    meshData = inventory;
    await act(async () => root.unmount());
    host.remove();
  }
});

it("renders a loading header and inventory until cached or live data arrives, without a placeholder machine total", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  const panel = () => <MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => {}} />;
  meshData = {
    thisMachine: { name: "this", ip: "127.0.0.1" }, services: [], peers: [],
    loading: true, error: null, loaded: false, refresh: () => {},
  };
  try {
    await act(async () => root.render(panel()));
    expect(host.textContent).not.toContain("0 machines");
    expect(host.querySelector('[aria-busy="true"]')?.textContent).toBe("Loading peers");
    expect(host.querySelector('section[aria-label="Mesh inventory"][aria-busy="true"]')).not.toBeNull();
    expect(host.textContent).not.toContain("127.0.0.1");

    const second = { ...inventory.peers[0], instance_id: "second", name: "Second machine", online: true };
    registryOnlyMachine = true;
    meshData = { ...inventory, peers: [...inventory.peers, second], error: null, loading: true };
    await act(async () => root.render(panel()));
    expect(host.textContent).toContain("4 machines · 2 connected");
    expect(host.querySelector('section[aria-label^="Registry only,"]')).not.toBeNull();
    expect(host.querySelector('section[aria-label="Mesh inventory"]')).toBeNull();
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"]')).not.toBeNull();
  } finally {
    registryOnlyMachine = false;
    meshData = inventory;
    await act(async () => root.unmount());
    host.remove();
  }
});

it("opens the intended peer with a duplicate name and dismisses its drawer before closing Mesh on the next Escape", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  function Harness() {
    const [open, setOpen] = useState(true);
    return open ? <MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => setOpen(false)} /> : null;
  }
  meshData = { ...inventory, thisMachine: { ...inventory.thisMachine, name: inventory.peers[0].name } };
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => host.querySelector<HTMLElement>('[role="button"][aria-label^="Open Remote machine,"][aria-label$="offline"]')!.click());
    const drawer = host.querySelector('[role="dialog"]');
    expect(drawer?.textContent).toContain(inventory.peers[0].ip);
    expect(drawer!.contains(document.activeElement)).toBe(true);
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true, cancelable: true })));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[role="tablist"][aria-label="Mesh sections"]')).not.toBeNull();
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true, cancelable: true })));
    expect(host.childElementCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    meshData = inventory;
  }
});

it("shows the access card directly in the graph without a duplicate details dialog", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  try {
    await act(async () => root.render(<MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => {}} />));
    const web = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Web details');
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"] img')).not.toBeNull();
    expect(web).toBeUndefined();
    expect(host.querySelector('section[role="status"][aria-label]')).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="web-access-status"]')).toBeNull();
    expect(host.querySelector('[role="region"][aria-label="Mesh UI"]')?.textContent).toContain('host.tail.ts' + '.net');
    const expand = host.querySelector<HTMLButtonElement>('button[aria-label="Expand Mesh UI"]');
    expect(expand).not.toBeNull();
    await act(async () => expand!.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Collapse Mesh UI"]')!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();

  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("renders authoritative daemon and schedule data in the map and peer sections", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  const navigated: string[][] = [];
  try {
    await act(async () => root.render(<>
      <section aria-label="Mesh resource source">
        <MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => {}} />
        <ServiceDrawer state={{ kind: "peer", id: inventory.peers[0].instance_id }} services={inventory.services} peers={inventory.peers} thisMachineName="Local" onClose={() => {}} onActionDone={() => {}} />
      </section>
      <GeneralInventorySections generalWorkspaceId={workspaces[0].id} workspaces={workspaces} teams={teams} tabs={tabs} inventory={inventory} jobs={[]} onCloseTab={() => {}} onRenameTab={() => {}} onNavigate={(workspaceId, tabId) => navigated.push([workspaceId, tabId])} />
    </>));
    const mesh = host.querySelector('section[aria-label="Mesh resource source"]')!;
    expect(mesh.textContent).toContain(daemon.name);
    expect(mesh.textContent).toContain(schedule.name);
    expect(host.querySelector('section[aria-label="Jobs"]')).toBeNull();
    expect(host.querySelector('section[aria-label="Services"] button[aria-expanded]')).toBeNull();
    for (const name of ["Utility shells"]) {
      const toggle = host.querySelector<HTMLButtonElement>(`section[aria-label="${name}"] button[aria-expanded]`)!;
      if (toggle.getAttribute("aria-expanded") !== "true") await act(async () => toggle.click());
    }
    for (const resource of [daemon, schedule]) {
      expect(host.querySelector(`button[aria-label="Open ${resource.name}, machine ${resource.machine_name}"]`)).toBeNull();
    }
    const utility = host.querySelector<HTMLButtonElement>(`button[aria-label="Open tab qa shell, ${shell.title}"]`);
    expect(utility).not.toBeNull();
    await act(async () => utility!.click());
    expect(navigated).toEqual([[workspaces[0].id, shell.id]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps the graph hidden while checking sign-in and when signed out, even with cached inventory", async () => {
  presence = "pending";
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  const render = () => act(async () => root.render(<MeshPanel api={config.api} config={config} onConfigUpdate={async () => {}} onClose={() => {}} />));
  try {
    await render();
    expect(host.querySelector('[aria-label="Mesh UI"]')).toBeNull();
    expect(host.textContent).not.toContain("Sign in to connect your machines");
    presence = "signed_out";
    await render();
    expect(host.textContent).toContain("Mesh");
    expect(host.textContent).toContain("Sign in to connect your machines");
    expect(host.textContent).not.toMatch(/\b\d+ (?:peer|machine)s?\b/);
    expect(host.querySelector('[aria-label="Mesh UI"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    presence = "signed_in";
  }
});
