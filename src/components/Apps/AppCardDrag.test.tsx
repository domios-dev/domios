import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  useAllApps,
  resolveAppScope,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
  type AppScope,
} from "../../lib/workspaceApps";
import { StoreAppsTab, type StoreAppsData } from "../Extensions/StoreAppsTab";
import { buildStoreAppItems, type MuxContextSnapshot, type StoreAppsListResponse } from "../Extensions/storeModel";
import { SharedSidebarDnd, SidebarDnd, SortableRow, sameGroupCollision } from "../Sidebar/sortable";
import { appCardDropError, appCardTarget, resolveAppCardDrop, storeAppCardSource } from "./appCardDropModel";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import { ScopedAppsSidebarSection, resetScopedAppsDisclosureForTest } from "./WorkspaceAppsSidebarList";
import { useAppScopeDrop } from "./useAppScopeDrop";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const general: AppScope = { kind: "general" };
const team: AppScope = { kind: "team", team_id: "team-1" };
const tab: AppScope = { kind: "tab", tab_id: "agent" };
const emptyMux: MuxContextSnapshot = { workspaces: [], teams: [], tabs: {}, activeWorkspaceId: null };
const running: ActiveAppInstance = {
  app_id: "app-1",
  workspace_id: "source",
  title: "Canvas",
  saved: false,
  source: { kind: "url", url: "https://example.test" },
  serve_url: "https://example.test", frame_url: "https://example.test",
  controller_tab_id: null,
  revision: 1,
  created_at: 1,
  scope: general,
};
const saved: SavedWorkspaceApp = {
  id: "saved-1",
  slug: "canvas",
  title: "Canvas",
  source: running.source,
  protocol_version: 1,
  created_at: 1,
  updated_at: 1,
};

describe("app card scope decisions", () => {
  it.each([general, team, tab])("installs stopped apps into $kind, launches installed apps, rebinds running apps, and skips their current scope", scope => {
    expect(resolveAppCardDrop({ kind: "saved", app: saved }, scope)).toEqual({ kind: "install-launch", slug: "canvas", scope });
    expect(resolveAppCardDrop({ kind: "saved", app: { ...saved, installed_scopes: [scope] } }, scope)).toEqual({ kind: "launch", slug: "canvas", scope });
    expect(resolveAppCardDrop({ kind: "running", app: { ...running, scope } }, scope)).toEqual({ kind: "noop" });
    const other: AppScope = scope.kind === "general" ? team : general;
    expect(resolveAppCardDrop({ kind: "running", app: { ...running, scope: other } }, scope)).toEqual({ kind: "bind", appId: "app-1", scope });
  });
  it("resolves legacy controllers and bundled Team installations", () => {
    expect(resolveAppCardDrop({ kind: "running", app: { ...running, scope: undefined, controller_tab_id: "agent" } }, tab)).toEqual({ kind: "noop" });
    expect(resolveAppCardDrop({ kind: "saved", app: { ...saved, bundled_by_team: "team-1" } }, team).kind).toBe("launch");
  });
  it("accepts scopes and agent owners, excluding surfaces and unrelated groups", () => {
    expect(appCardTarget("tab:agent", { group: "tab", groupKey: "ws" })).toEqual(tab);
    expect(appCardTarget("tab:browser", { group: "tab", groupKey: "ws", canBindApp: false })).toBeUndefined();
    expect(appCardTarget("scope", { group: "app-scope-drop", groupKey: "ws", targetScope: team })).toEqual(team);
    expect(appCardTarget("ws:ws", { group: "workspace", groupKey: "ws" })).toBeUndefined();
  });
  it.each([general, team, tab])("excludes every target representation of a running app's current $kind scope", scope => {
    const source = { kind: "running" as const, app: { ...running, scope } };
    expect(appCardTarget("scope", { group: "app-scope-drop", groupKey: "ws", targetScope: scope }, source)).toBeUndefined();
    if (scope.kind === "tab") {
      expect(appCardTarget("tab:agent", { group: "tab", groupKey: "ws" }, source)).toBeUndefined();
      expect(appCardTarget("tab:agent", { group: "tab", groupKey: "ws" }, { ...source, app: { ...running, scope: undefined, controller_tab_id: "agent" } })).toBeUndefined();
    }
    if (scope.kind === "general") expect(appCardTarget("owner", { group: "app-owner-drop", groupKey: "ws" }, source)).toBeUndefined();
    expect(appCardTarget("scope", { group: "app-scope-drop", groupKey: "ws", targetScope: scope }, { kind: "saved", app: saved })).toEqual(scope);
  });
  it("formats all drop failures through the shared helper", () => {
    expect(appCardDropError({ kind: "saved", app: saved })).toBe("Couldn’t launch Canvas here.");
    expect(appCardDropError({ kind: "running", app: running })).toBe("Couldn’t move Canvas here.");
    expect(appCardDropError({ kind: "saved", app: saved }, true)).toBe("Couldn’t launch Canvas. It’s still installed here.");
  });
  it("does not bind a card outside the sidebar even at the same vertical position", () => {
    const data = { group: "app-card", source: { kind: "running", app: running }, onDrop: vi.fn() };
    const container = { id: "tab:agent", disabled: false, data: { current: { group: "tab", groupKey: "ws" } }, rect: { current: new DOMRect(0, 100, 220, 40) } };
    const args = {
      active: { id: "card", data: { current: data } },
      droppableContainers: [container],
      droppableRects: new Map([[container.id, container.rect.current]]),
      collisionRect: new DOMRect(400, 100, 200, 100),
      pointerCoordinates: { x: 450, y: 120 },
    };
    expect(sameGroupCollision(args as unknown as Parameters<typeof sameGroupCollision>[0])).toEqual([]);
    expect(sameGroupCollision({ ...args, pointerCoordinates: { x: 110, y: 120 } } as unknown as Parameters<typeof sameGroupCollision>[0]).map(hit => hit.id)).toEqual(["tab:agent"]);
  });
});

describe("storeAppCardSource mapping", () => {
  it("maps a saved app with a slug to saved even when stopped or running once", () => {
    const [stoppedItem] = buildStoreAppItems({ active: [], saved: [saved] }, emptyMux);
    const stoppedSource = storeAppCardSource(stoppedItem);
    expect(stoppedSource?.kind).toBe("saved");
    expect(resolveAppCardDrop(stoppedSource!, general)).toEqual({ kind: "install-launch", slug: "canvas", scope: general });

    const [runningOnceItem] = buildStoreAppItems(
      { active: [{ ...running, slug: "canvas", saved: true }], saved: [{ ...saved, installed_scopes: [general] }] },
      emptyMux,
    );
    const runningOnceSource = storeAppCardSource(runningOnceItem);
    expect(runningOnceSource?.kind).toBe("saved");
    expect(resolveAppCardDrop(runningOnceSource!, tab)).toEqual({ kind: "install-launch", slug: "canvas", scope: tab });
    expect(resolveAppCardDrop(runningOnceSource!, general)).toEqual({ kind: "launch", slug: "canvas", scope: general });
  });

  it("maps several running instances with a slug to saved so dropping launches a new instance", () => {
    const [multiWithSaved] = buildStoreAppItems(
      {
        active: [
          { ...running, app_id: "app-1", slug: "canvas", saved: true, scope: general },
          { ...running, app_id: "app-2", slug: "canvas", saved: true, scope: team },
        ],
        saved: [saved],
      },
      emptyMux,
    );
    expect(storeAppCardSource(multiWithSaved)?.kind).toBe("saved");

    const [multiWithoutSavedRecord] = buildStoreAppItems(
      {
        active: [
          { ...running, app_id: "app-1", slug: "canvas", scope: general },
          { ...running, app_id: "app-2", slug: "canvas", scope: team },
        ],
        saved: [],
      },
      emptyMux,
    );
    const source = storeAppCardSource(multiWithoutSavedRecord);
    expect(source?.kind).toBe("saved");
    expect(resolveAppCardDrop(source!, tab)).toEqual({ kind: "install-launch", slug: "canvas", scope: tab });
  });

  it("maps a single running instance with no slug to running (bind) and normalizes wire scope", () => {
    const [ephemeralGeneral] = buildStoreAppItems({ active: [{ ...running, slug: null }], saved: [] }, emptyMux);
    const generalSource = storeAppCardSource(ephemeralGeneral);
    expect(generalSource?.kind).toBe("running");
    expect(resolveAppCardDrop(generalSource!, general)).toEqual({ kind: "noop" });
    expect(resolveAppCardDrop(generalSource!, tab)).toEqual({ kind: "bind", appId: "app-1", scope: tab });

    const [ephemeralTeam] = buildStoreAppItems(
      { active: [{ ...running, slug: null, scope: "team", team_id: "team-1" }], saved: [] },
      emptyMux,
    );
    const teamSource = storeAppCardSource(ephemeralTeam);
    expect(teamSource?.kind).toBe("running");
    expect(resolveAppCardDrop(teamSource!, team)).toEqual({ kind: "noop" });
    expect(resolveAppCardDrop(teamSource!, general)).toEqual({ kind: "bind", appId: "app-1", scope: general });
  });

  it("returns null for a stopped ephemeral snapshot with no slug and no running instances", () => {
    const [ephemeral] = buildStoreAppItems({ active: [{ ...running, slug: null }], saved: [] }, emptyMux);
    expect(storeAppCardSource({ ...ephemeral, status: "stopped", instances: [], activeInstance: null })).toBeNull();
  });
});

let host: HTMLDivElement;
let root: Root;
let inventory: StoreAppsListResponse;
let onSelectId: ReturnType<typeof vi.fn<(id: string | null) => void>>;
const install = vi.fn(async () => saved);
const launch = vi.fn(async (_slug: string, scope: AppScope) => {
  const app = { ...running, scope, workspace_id: "destination" };
  inventory.active = [app];
  return app;
});
const bind = vi.fn(async (_id: string, controller: string | null, scope?: AppScope) => {
  const app = { ...running, controller_tab_id: controller, scope };
  inventory.active = [app];
  return app;
});
const uninstall = vi.fn(async () => saved);
const reorderTabs = vi.fn();
const rect = (x: number, y: number, width: number, height: number) => new DOMRect(x, y, width, height);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  onSelectId = vi.fn<(id: string | null) => void>();
  resetScopedAppsDisclosureForTest();
  __resetWorkspaceAppsStoreForTest();
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  inventory = { active: [], saved: [saved] };
  __setWorkspaceAppsClientForTest({
    list: async () => inventory as unknown as { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[] },
    install,
    launch,
    bind,
    uninstall,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === "store-app-card") return rect(400, 100, 240, 180);
    if (this.dataset.dndId === "tab:agent") return rect(0, 120, 220, 40);
    if (this.dataset.fixtureScope || this.dataset.appScope) return rect(0, 200, 220, 40);
    return rect(0, 0, 1000, 800);
  });
});

afterEach(async () => {
  await act(async () => { vi.runOnlyPendingTimers(); });
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  __resetWorkspaceAppsStoreForTest();
  __setListenForTest(null);
  __setInvokeForTest(null);
});

function ScopeTarget({ scope }: { scope: AppScope }) {
  const drop = useAppScopeDrop(scope, "destination");
  return <div {...drop} data-fixture-scope="true">Target</div>;
}

function AttachmentRows() {
  const apps = useAllApps();
  return apps.active.filter(app => resolveAppScope(app).kind === "tab").map(app =>
    <WorkspaceAppAttachmentRow
      key={app.app_id}
      app={app}
      workspaceId="destination"
      isActive={true}
      insetPx={0}
      sortable={false}
      onOpen={(workspaceId, appId) => workspaceAppsSelectionStore.openApp(workspaceId, appId)}
      onClose={vi.fn()}
    />);
}

function storeData(): StoreAppsData {
  return {
    response: inventory,
    loading: false,
    loaded: true,
    error: null,
    refresh: vi.fn(async () => undefined),
  };
}

async function mount(scope?: AppScope, showRows = false) {
  await act(async () => root.render(<SharedSidebarDnd>
    <aside><SidebarDnd handlers={{ reorderTabs, reorderDisplay: vi.fn(), reorderWorkspaces: vi.fn() }}>
      <SortableRow id="tab:agent" data={{ group: "tab", groupKey: "destination", workspaceId: "destination" }}><button type="button">Agent</button></SortableRow>
      {scope && <ScopeTarget scope={scope} />}
      {showRows && <><AttachmentRows /><ScopedAppsSidebarSection scope={scope ?? general} workspaceId="destination" sectionLabel="Apps" /></>}
    </SidebarDnd></aside>
    <main>
      <StoreAppsTab
        data={storeData()}
        filter="all"
        query=""
        onClearSearch={vi.fn()}
        onShowAll={vi.fn()}
        selectedId={null}
        onSelectId={onSelectId}
      />
    </main>
  </SharedSidebarDnd>));
}

async function pickUp(target?: HTMLElement) {
  const card = target ?? host.querySelector<HTMLElement>('[data-testid="store-app-card"]')!;
  await act(async () => {
    card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 430, clientY: 130 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 130, buttons: 1 }));
  });
}

async function release(x = 110, y = 140) {
  await act(async () => document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y, buttons: 1 })));
  await act(async () => document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x, clientY: y, button: 0 })));
}

it("drags a Store Apps card across surfaces onto an agent and shows preview, target states, and launches once", async () => {
  await mount();
  await pickUp();
  expect(document.querySelector(".app-card-drag-preview")?.textContent).toContain("Canvas");
  expect(host.querySelector('[data-dnd-id="tab:agent"]')?.getAttribute("data-app-card-target")).toBe("ready");
  await act(async () => document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 110, clientY: 140, buttons: 1 })));
  expect(host.querySelector('[data-dnd-id="tab:agent"]')?.getAttribute("data-app-card-target")).toBe("over");
  await act(async () => document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 110, clientY: 140, button: 0 })));
  expect(install).toHaveBeenCalledExactlyOnceWith("canvas", tab);
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
  expect(bind).not.toHaveBeenCalled();
  expect(reorderTabs).not.toHaveBeenCalled();
  expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-1");
});

it.each([general, team])("launches saved Store Apps cards in a $kind header target", async scope => {
  await mount(scope);
  await pickUp();
  await release(110, 220);
  expect(install).toHaveBeenCalledExactlyOnceWith("canvas", scope);
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", scope, "destination");
});

it("rebinds a single running ephemeral Store Apps card without installing or launching", async () => {
  inventory = { active: [{ ...running, slug: null }], saved: [] };
  await mount();
  await pickUp();
  await release();
  expect(bind).toHaveBeenCalledExactlyOnceWith("app-1", "agent", tab);
  expect(install).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it("launches a new instance when dragging a Store card with several running instances and a slug", async () => {
  inventory = {
    active: [
      { ...running, app_id: "app-1", slug: "canvas", saved: true, scope: general },
      { ...running, app_id: "app-2", slug: "canvas", saved: true, scope: team },
    ],
    saved: [saved],
  };
  await mount();
  await pickUp();
  await release();
  expect(install).toHaveBeenCalledExactlyOnceWith("canvas", tab);
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
  expect(bind).not.toHaveBeenCalled();
});

it("launches an already installed saved Store app without reinstalling it", async () => {
  inventory = { active: [], saved: [{ ...saved, installed_scopes: [tab] }] };
  await mount();
  await pickUp();
  await release();
  expect(install).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
});

it("selects a Store Apps card on click without movement and suppresses click after a drag", async () => {
  await mount();
  const card = host.querySelector<HTMLElement>('[data-testid="store-app-card"]')!;
  await act(async () => {
    card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 430, clientY: 130 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 434, clientY: 132, buttons: 1 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 434, clientY: 132, button: 0 }));
    card.click();
  });
  expect(onSelectId).toHaveBeenCalledExactlyOnceWith("saved-1");
  expect(install).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();

  onSelectId.mockClear();
  await pickUp(card);
  await release(430, 130);
  await act(async () => { card.click(); });
  expect(onSelectId).not.toHaveBeenCalled();
});

it("never starts a drag from inner Open or Stop card buttons", async () => {
  inventory = { active: [{ ...running, slug: null }], saved: [] };
  await mount();
  const stopBtn = host.querySelector<HTMLButtonElement>('[data-testid="store-app-stop-btn"]')!;
  const openBtn = host.querySelector<HTMLButtonElement>('[data-testid="store-app-open-btn"]')!;
  for (const button of [stopBtn, openBtn]) {
    await pickUp(button);
    expect(document.querySelector(".app-card-drag-preview")).toBeNull();
    expect(host.querySelector('[data-testid="store-app-card"]')?.hasAttribute("data-card-dragging")).toBe(false);
    await release();
  }
  expect(bind).not.toHaveBeenCalled();
});

it("supports keyboard pickup, target navigation, drop, and Enter selection on the Store card", async () => {
  await mount();
  const card = host.querySelector<HTMLElement>('[data-testid="store-app-card"]')!;
  card.focus();
  await act(async () => card.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Enter", key: "Enter" })));
  expect(onSelectId).toHaveBeenCalledExactlyOnceWith("saved-1");

  await act(async () => card.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " })));
  await act(async () => { vi.runOnlyPendingTimers(); });
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "ArrowLeft", key: "ArrowLeft" })));
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " })));
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
});

it("leaves apps unchanged when released outside or cancelled with Escape", async () => {
  await mount();
  await pickUp();
  await release(750, 140);
  await pickUp();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Escape", key: "Escape" })));
  expect(install).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
});

it("rolls a new installation back and presents a human sentence if launching fails", async () => {
  launch.mockRejectedValueOnce(new Error("backend_internal_error"));
  await mount();
  await pickUp();
  await release();
  expect(uninstall).toHaveBeenCalledExactlyOnceWith("canvas", tab);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(appCardDropError({ kind: "saved", app: saved }));
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
  expect(host.textContent).not.toContain("backend_internal_error");
  expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
});

it.each([general, team, tab])("never wakes or accepts a running ephemeral card's current $kind target", async scope => {
  inventory = { active: [{ ...running, slug: null, scope }], saved: [] };
  await mount(scope.kind === "tab" ? undefined : scope, true);
  const row = host.querySelector<HTMLElement>(scope.kind === "tab" ? ".workspace-app-attachment-row" : ".scoped-app-row")!;
  await act(async () => row.querySelector("button")!.click());
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
  await pickUp();
  const target = host.querySelector(scope.kind === "tab" ? '[data-dnd-id="tab:agent"]' : "[data-fixture-scope]");
  expect(target?.hasAttribute("data-app-card-target")).toBe(false);
  if (scope.kind !== "tab") expect(host.querySelector(".scoped-apps-section")?.hasAttribute("data-app-card-target")).toBe(false);
  await release(110, scope.kind === "tab" ? 140 : 220);
  expect(bind).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
});

it.each([general, team, tab])("marks only the successful $kind result, clears arrival, and keeps selection and remount quiet", async scope => {
  await mount(scope.kind === "tab" ? undefined : scope, true);
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
  await pickUp();
  await release(110, scope.kind === "tab" ? 140 : 220);
  const row = host.querySelector<HTMLElement>(scope.kind === "tab" ? ".workspace-app-attachment-row" : ".scoped-app-row")!;
  expect(row?.dataset.appArrived).toBe("app-1");
  const end = new Event("animationend", { bubbles: true });
  Object.defineProperty(end, "animationName", { value: "app-card-home" });
  await act(async () => row.dispatchEvent(end));
  expect(row.hasAttribute("data-app-arrived")).toBe(false);
  await act(async () => row.querySelector("button")!.click());
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
  if (scope.kind !== "tab") {
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="apps-collapse-toggle"]')!;
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    expect(host.querySelector("[data-app-arrived]")).toBeNull();
  }
  await act(async () => root.render(null));
  await mount(scope.kind === "tab" ? undefined : scope, true);
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
});

it("uses the running-app failure helper after a bind fails", async () => {
  inventory = { active: [{ ...running, slug: null }], saved: [] };
  bind.mockRejectedValueOnce(new Error("bind failed"));
  await mount();
  await pickUp();
  await release();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(appCardDropError({ kind: "running", app: running }));
});

it("uses the rollback failure helper when the installation remains", async () => {
  launch.mockRejectedValueOnce(new Error("launch failed"));
  uninstall.mockRejectedValueOnce(new Error("uninstall failed"));
  await mount();
  await pickUp();
  await release();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(appCardDropError({ kind: "saved", app: saved }, true));
  expect(host.querySelector("[data-app-arrived]")).toBeNull();
});
