import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { applyCloudAvailability, useCloudMachinesEnabled } from "../../lib/cloudMachines/availability";
import {
  __setCloudMachinesUiEnabledForTest,
  CLOUD_MACHINES_UI_ENABLED,
  isCloudMachinesUiEnabled,
} from "../../lib/cloudMachines/featureFlag";
import type { CloudReceipt, CloudUsagePayload } from "../../lib/cloudMachines/types";
import type { AppConfig } from "../../lib/types";
import { CloudBootstrapPanel } from "../CloudBootstrap/CloudBootstrapPanel";
import { CloudTopUpDialog } from "../billing/CloudTopUpDialog";
import { CloudTopUpReturnDialog } from "../billing/CloudTopUpReturnDialog";
import { cloudExecution } from "../Terminal/cloudExecution";
import { useMachinePlacementInventory } from "../shared/useMachinePlacementInventory";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { AccountMeshClientProvider } from "./accountMeshClient";
import { FakeAccountMeshClient, snapshot } from "./accountMachines.testdata";
import { CloudMachineCard } from "./CloudMachineCard";
import { CloudMachineDrawer } from "./CloudMachineDrawer";
import { CloudMachineSlot } from "./CloudMachineSlot";
import { CloudUsageMeter } from "./CloudUsageMeter";
import { MeshCanvas, type CanvasCloud } from "./MeshCanvas";
import { MeshPanel } from "./MeshPanel";
import { MESH_VIEW_MODE_STORAGE_KEY } from "./meshViewModeModel";
import { ServiceDrawer } from "./ServiceDrawer";
import { useCloudMachines, useCloudUsage } from "./useCloudMachines";
import type { MeshDataResult } from "./useMeshData";
import { webUiSnapshot } from "./webUiFixture.testdata";

const listCloudMachinesMock = vi.fn(async () => [MACHINE]);
const getCloudUsageMock = vi.fn(async () => USAGE);
const getCloudBootstrapStatusMock = vi.fn(async () => ({ machine_id: "cm_1" }));
const bridgeInvokeMock = vi.fn(async (command: string) => {
  if (command === "get_serve_status") {
    return { installed: true, active: true, snapshot: webUiSnapshot("ready") };
  }
  if (command === "mesh_list_peers") {
    return {
      local_instance_name: "Studio",
      paired: [
        {
          instance_id: "peer-mac",
          instance_name: "MacBook",
          addresses: [],
          api_port: 7685,
          online: true,
          access_level: "full",
          relay_protocol_version: 2,
        },
        {
          instance_id: "peer-cloud-1",
          instance_name: "FlyBox",
          addresses: [],
          api_port: 7687,
          online: true,
          access_level: "full",
          relay_protocol_version: 2,
          kind: "cloud",
        },
      ],
    };
  }
  return { api_port: 7686, local_ip: "192.0.2.2", web_listener: "198.51.100.2:7686" };
});

vi.mock("../../lib/cloudMachines/client", async (original) => ({
  ...(await original<typeof import("../../lib/cloudMachines/client")>()),
  listCloudMachines: () => listCloudMachinesMock(),
  getCloudUsage: () => getCloudUsageMock(),
}));

vi.mock("../../lib/cloudBootstrap/client", async (original) => ({
  ...(await original<typeof import("../../lib/cloudBootstrap/client")>()),
  getCloudBootstrapStatus: () => getCloudBootstrapStatusMock(),
}));

vi.mock("../../lib/bridge", async (original) => ({
  ...(await original<typeof import("../../lib/bridge")>()),
  invoke: (command: string) => bridgeInvokeMock(command),
  listen: async () => () => {},
}));

vi.mock("./useMeshData", () => ({
  useMeshData: (): MeshDataResult => ({
    thisMachine: { name: "Studio", ip: "127.0.0.1" },
    services: [],
    peers: [
      {
        instance_id: "peer-mac",
        name: "MacBook",
        ip: "198.51.100.1",
        api_port: 7686,
        online: true,
        access_level: "full",
        last_seen: null,
        relay_protocol_version: 2,
      },
      {
        instance_id: "peer-cloud-1",
        name: "FlyBox",
        ip: "198.51.100.2",
        api_port: 7686,
        online: true,
        access_level: "full",
        last_seen: null,
        relay_protocol_version: 2,
        isCloud: true,
      },
    ],
    loading: false,
    error: null,
    loaded: true,
    refresh: () => {},
  }),
}));

vi.mock("./useMeshAccount", () => ({
  useMeshAccount: () => ({ presence: "signed_in", uid: "uid-1", signIn: async () => {}, signingIn: false }),
}));

vi.mock("./useCanvasTailscale", () => ({ useCanvasTailscale: () => undefined }));
vi.mock("qrcode", () => ({ default: { toDataURL: async () => "data:image/png;base64,fixture" } }));
vi.mock("@codeterm/canvas-camera", async (original) => ({
  ...(await original<typeof import("@codeterm/canvas-camera")>()),
  formatLayerTransform: () => "",
  useCanvasViewport: () => ({
    containerRef: { current: null },
    layerRef: { current: null },
    transform: { x: 0, y: 0, scale: 1 },
    handlers: {},
    transformRef: { current: { x: 0, y: 0, scale: 1 } },
    setTransform: () => {},
    fitToView: () => {},
    zoomBy: () => {},
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USAGE: CloudUsagePayload = {
  used: 2,
  allowance: 10,
  purchased: 25,
  remaining: 33,
  cap: 50,
  burn_per_size: { small: 1 },
  currency: "USD",
  period_end_at: Date.UTC(2026, 11, 1) / 1000,
  plan: "pro",
};

const MACHINE: CloudReceipt = {
  kind: "cloud",
  machine_id: "cm_1",
  name: "FlyBox",
  provider: "fly_machines",
  size: "small",
  state: "awake",
  sleep_mode: "stop_billed",
  uptime_secs: 600,
  billing_notice: "",
};

const hosts: HTMLDivElement[] = [];

afterEach(() => {
  __setCloudMachinesUiEnabledForTest(null);
  applyCloudAvailability(false);
  window.localStorage.clear();
  listCloudMachinesMock.mockClear();
  getCloudUsageMock.mockClear();
  getCloudBootstrapStatusMock.mockClear();
  bridgeInvokeMock.mockClear();
  while (hosts.length) hosts.pop()!.remove();
});

function createHost() {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  return { host, root: createRoot(host) };
}

it("defaults CLOUD_MACHINES_UI_ENABLED to false and suppresses availability even when backend reports enabled", async () => {
  expect(CLOUD_MACHINES_UI_ENABLED).toBe(false);
  expect(isCloudMachinesUiEnabled()).toBe(false);
  expect(cloudExecution.enabled).toBe(false);

  let reportedEnabled = true;
  function Probe() {
    reportedEnabled = useCloudMachinesEnabled();
    return null;
  }

  const { root } = createHost();
  try {
    await act(async () => {
      applyCloudAvailability(true);
      root.render(<Probe />);
    });
    expect(reportedEnabled).toBe(false);

    await act(async () => {
      __setCloudMachinesUiEnabledForTest(true);
    });
    expect(reportedEnabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("suppresses background useCloudUsage and useCloudMachines fetches while the default flag is off", async () => {
  let observedUsage: CloudUsagePayload | null = USAGE;
  let observedMachines: CloudReceipt[] = [MACHINE];

  function Probe() {
    const usage = useCloudUsage(true);
    const machines = useCloudMachines(true, true);
    observedUsage = usage.usage;
    observedMachines = machines.machines;
    return null;
  }

  const { root } = createHost();
  try {
    await act(async () => {
      applyCloudAvailability(true);
      root.render(<Probe />);
    });
    expect(listCloudMachinesMock).not.toHaveBeenCalled();
    expect(getCloudUsageMock).not.toHaveBeenCalled();
    expect(observedUsage).toBeNull();
    expect(observedMachines).toEqual([]);

    await act(async () => {
      __setCloudMachinesUiEnabledForTest(true);
    });
    expect(listCloudMachinesMock).toHaveBeenCalledTimes(1);
    expect(getCloudUsageMock).toHaveBeenCalledTimes(2);
    expect(observedMachines).toEqual([MACHINE]);
    expect(observedUsage).toEqual(USAGE);
  } finally {
    await act(async () => root.unmount());
  }
});

it("hides Cloud VPS cards, drawers, usage meter, billing dialogs, and bootstrap panel while default-disabled", async () => {
  const onPairComputer = vi.fn();
  const onCreateCloud = vi.fn();
  const { host, root } = createHost();
  try {
    await act(async () => {
      root.render(
        <>
          <CloudMachineCard machine={MACHINE} usage={USAGE} />
          <CloudMachineDrawer
            machine={MACHINE}
            usage={USAGE}
            idleSleepMinutes={15}
            onClose={() => {}}
            onTopUp={() => {}}
            onRedeem={vi.fn()}
            onSleep={vi.fn()}
            onWake={vi.fn()}
            onDelete={vi.fn(async () => true)}
          />
          <CloudUsageMeter usage={USAGE} onTopUp={() => {}} onRedeem={vi.fn()} />
          <CloudTopUpDialog mode="topup" usage={USAGE} onClose={() => {}} />
          <CloudTopUpReturnDialog addedHours={10} newBalance={43} rolloverSentence={null} onClose={() => {}} />
          <CloudBootstrapPanel machineId="cm_1" />
          <ServiceDrawer
            state={{ kind: "cloud", machineId: "cm_1" }}
            services={[]}
            peers={[]}
            thisMachineName="Studio"
            onClose={() => {}}
            onActionDone={() => {}}
            cloudDrawer={{
              machines: [MACHINE],
              usage: USAGE,
              idleSleepMinutes: 15,
              busyMachineId: null,
              actionError: null,
              onTopUp: () => {},
              onRedeem: vi.fn(),
              onSleep: vi.fn(),
              onWake: vi.fn(),
              onDelete: vi.fn(async () => true),
            }}
          />
          <CloudMachineSlot
            usage={USAGE}
            isFree={false}
            onCreateCloud={onCreateCloud}
            onPairComputer={onPairComputer}
            onCancel={() => {}}
          />
        </>,
      );
    });

    expect(host.querySelector('[data-testid="cloud-machine-card"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-machine-drawer"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-usage-meter"]')).toBeNull();
    expect(host.querySelector('[aria-label="Cloud warm bootstrap"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(getCloudBootstrapStatusMock).not.toHaveBeenCalled();

    const radios = Array.from(host.querySelectorAll('[role="radio"]'));
    expect(radios).toHaveLength(1);
    expect(radios[0].textContent).toContain("One of your computers");
    expect(host.textContent).not.toContain("Cloud machine");
    const continueBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Continue")!;
    await act(async () => continueBtn.click());
    expect(onPairComputer).toHaveBeenCalledOnce();
    expect(onCreateCloud).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("routes MeshPanel + Add Machine straight to pairing, suppresses cloud top-up and cloud fetches, and hides cloud rows", async () => {
  const config = { api: { port: 7686, token: "private-token" }, mesh: { enabled: true } } as AppConfig;
  const actions = { upsertToast: vi.fn() } as unknown as MultiplexerActionsContextType;
  const client = new FakeAccountMeshClient(snapshot());
  const onCloudTopUpOpened = vi.fn();
  const { host, root } = createHost();
  try {
    applyCloudAvailability(true);
    await act(async () => {
      root.render(
        <MultiplexerActionsContext.Provider value={actions}>
          <AccountMeshClientProvider value={client}>
            <MeshPanel
              api={config.api}
              config={config}
              onConfigUpdate={async () => {}}
              onClose={() => {}}
              tabRequest={{ tab: "inventory", newMachine: true, cloudTopUp: true, seq: 9 }}
              onCloudTopUpOpened={onCloudTopUpOpened}
            />
          </AccountMeshClientProvider>
        </MultiplexerActionsContext.Provider>,
      );
    });

    expect(host.querySelector('section[aria-label="My machines"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cloud-new-machine-slot"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onCloudTopUpOpened).not.toHaveBeenCalled();
    expect(listCloudMachinesMock).not.toHaveBeenCalled();
    expect(getCloudUsageMock).not.toHaveBeenCalled();

    // Switch to Inventory and click + Add machine: must jump straight to Network (pairing), never opening CloudMachineSlot.
    const inventoryTab = host.querySelector<HTMLButtonElement>('[data-testid="mesh-tab-inventory"]')!;
    await act(async () => inventoryTab.click());
    expect(host.querySelector('[data-testid="cloud-machine-card"]')).toBeNull();
    expect(host.textContent).not.toContain("FlyBox");
    expect(host.textContent).toContain("MacBook");

    const addBtn = host.querySelector<HTMLButtonElement>('[data-testid="mesh-add-machine"]')!;
    expect(addBtn).not.toBeNull();
    await act(async () => addBtn.click());
    expect(host.querySelector('section[aria-label="My machines"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="cloud-new-machine-slot"]')).toBeNull();
    expect(listCloudMachinesMock).not.toHaveBeenCalled();
    expect(getCloudUsageMock).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("hides cloud machines and cloud hours badge in MeshCanvas list view and routes Add machine to onPairComputer", async () => {
  window.localStorage.setItem(MESH_VIEW_MODE_STORAGE_KEY, "list");
  const onOpenSlot = vi.fn();
  const onPairComputer = vi.fn();
  const cloud: CanvasCloud = {
    machines: [MACHINE],
    usage: USAGE,
    isFree: false,
    slotOpen: true,
    pendingCreate: null,
    onOpenSlot,
    onCloseSlot: () => {},
    onCreateCloud: () => {},
    onPairComputer,
    onSelectMachine: () => {},
    onTopUpMachine: () => {},
    onFailureAction: () => {},
  };

  const { host, root } = createHost();
  try {
    await act(async () => {
      root.render(
        <MeshCanvas
          cloud={cloud}
          thisMachine={{ name: "Studio", ip: "192.0.2.2" }}
          peers={[]}
          onPeerClick={() => {}}
          recentPushes={[]}
          width={1280}
          height={800}
        />,
      );
    });

    expect(host.querySelector('[data-testid="mesh-group-cloud"]')).toBeNull();
    expect(host.querySelector('[data-testid="cloud-new-machine-slot"]')).toBeNull();
    expect(host.textContent).not.toContain("FlyBox");
    expect(host.textContent).not.toContain("left this month");

    const addBtn = host.querySelector<HTMLButtonElement>('[data-testid="mesh-add-machine"]')!;
    await act(async () => addBtn.click());
    expect(onPairComputer).toHaveBeenCalledOnce();
    expect(onOpenSlot).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("filters cloud peers out of machine placement inventory while default-disabled", async () => {
  let observedIds: string[] = [];
  function Probe() {
    const { choices } = useMachinePlacementInventory(true);
    observedIds = choices?.map((choice) => choice.id) ?? [];
    return null;
  }

  const { root } = createHost();
  try {
    await act(async () => {
      root.render(<Probe />);
    });
    expect(observedIds).toContain("peer-mac");
    expect(observedIds).not.toContain("peer-cloud-1");
  } finally {
    await act(async () => root.unmount());
  }
});
