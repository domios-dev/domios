import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { __resetWorkspaceAppsStoreForTest, __setWorkspaceAppsClientForTest, workspaceAppsSelectionStore, type ActiveAppInstance, type SavedWorkspaceApp, type AppScope } from "../../lib/workspaceApps";
import { SharedSidebarDnd, SidebarDnd, SortableRow, sameGroupCollision } from "../Sidebar/sortable";
import { WorkspaceAppsPanel } from "./WorkspaceAppsPanel";
import { appCardTarget, resolveAppCardDrop } from "./appCardDropModel";
import { useAppScopeDrop } from "./useAppScopeDrop";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const general: AppScope = { kind: "general" };
const team: AppScope = { kind: "team", team_id: "team-1" };
const tab: AppScope = { kind: "tab", tab_id: "agent" };
const running: ActiveAppInstance = { app_id: "app-1", workspace_id: "source", title: "Canvas", saved: false,
  source: { kind: "url", url: "https://example.test" }, serve_url: "https://example.test", controller_tab_id: null, revision: 1, created_at: 1, scope: general };
const saved: SavedWorkspaceApp = { id: "saved-1", slug: "canvas", title: "Canvas", source: running.source, protocol_version: 1, created_at: 1, updated_at: 1 };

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
  it("does not bind a card outside the sidebar even at the same vertical position", () => {
    const data = { group: "app-card", source: { kind: "running", app: running }, onDrop: vi.fn() };
    const container = { id: "tab:agent", disabled: false, data: { current: { group: "tab", groupKey: "ws" } }, rect: { current: new DOMRect(0, 100, 220, 40) } };
    const args = { active: { id: "card", data: { current: data } }, droppableContainers: [container],
      droppableRects: new Map([[container.id, container.rect.current]]), collisionRect: new DOMRect(400, 100, 200, 100), pointerCoordinates: { x: 450, y: 120 } };
    expect(sameGroupCollision(args as unknown as Parameters<typeof sameGroupCollision>[0])).toEqual([]);
    expect(sameGroupCollision({ ...args, pointerCoordinates: { x: 110, y: 120 } } as unknown as Parameters<typeof sameGroupCollision>[0]).map(hit => hit.id)).toEqual(["tab:agent"]);
  });
});

let host: HTMLDivElement;
let root: Root;
let inventory: { active: ActiveAppInstance[]; saved: SavedWorkspaceApp[] };
const install = vi.fn(async () => saved);
const launch = vi.fn(async (_slug: string, scope: AppScope) => ({ ...running, scope, workspace_id: "destination" }));
const bind = vi.fn(async (_id: string, controller: string | null, scope?: AppScope) => ({ ...running, controller_tab_id: controller, scope }));
const uninstall = vi.fn(async () => saved);
const reorderTabs = vi.fn();
const rect = (x: number, y: number, width: number, height: number) => new DOMRect(x, y, width, height);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  __resetWorkspaceAppsStoreForTest();
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  inventory = { active: [], saved: [saved] };
  __setWorkspaceAppsClientForTest({ list: async () => inventory, install, launch, bind, uninstall });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.dndId?.startsWith("app-card:")) return rect(400, 100, 240, 180);
    if (this.dataset.dndId === "tab:agent") return rect(0, 120, 220, 40);
    if (this.dataset.fixtureScope) return rect(0, 200, 220, 40);
    return rect(0, 0, 1000, 800);
  });
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.restoreAllMocks(); vi.useRealTimers();
  __resetWorkspaceAppsStoreForTest(); __setListenForTest(null); __setInvokeForTest(null);
});

function ScopeTarget({ scope }: { scope: AppScope }) {
  const drop = useAppScopeDrop(scope, "destination");
  return <div {...drop} data-fixture-scope="true">Target</div>;
}

async function mount(scope?: AppScope) {
  await act(async () => root.render(<SharedSidebarDnd>
    <aside><SidebarDnd handlers={{ reorderTabs, reorderDisplay: vi.fn(), reorderWorkspaces: vi.fn() }}>
      <SortableRow id="tab:agent" data={{ group: "tab", groupKey: "destination", workspaceId: "destination" }}><button>Agent</button></SortableRow>
      {scope && <ScopeTarget scope={scope} />}
    </SidebarDnd></aside>
    <main><WorkspaceAppsPanel workspaceId="source" /></main>
  </SharedSidebarDnd>));
}

async function pickUp() {
  const card = host.querySelector<HTMLElement>("[data-dnd-id^='app-card:']")!;
  await act(async () => {
    card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 430, clientY: 130 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450, clientY: 130, buttons: 1 }));
  });
}
async function release(x = 110, y = 140) {
  await act(async () => document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y, buttons: 1 })));
  await act(async () => document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x, clientY: y, button: 0 })));
}

it("drags a stopped Apps-panel card across surfaces onto an agent and installs, launches and selects exactly once", async () => {
  await mount(); await pickUp(); await release();
  expect(install).toHaveBeenCalledExactlyOnceWith("canvas", tab);
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
  expect(bind).not.toHaveBeenCalled(); expect(reorderTabs).not.toHaveBeenCalled();
  expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-1");
});
it.each([general, team])("launches stopped cards in a $kind header target", async scope => {
  await mount(scope); await pickUp(); await release(110, 220);
  expect(install).toHaveBeenCalledExactlyOnceWith("canvas", scope);
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", scope, "destination");
});
it("rebinds a running card without installing or launching", async () => {
  inventory = { active: [running], saved: [] };
  await mount(); await pickUp(); await release();
  expect(bind).toHaveBeenCalledExactlyOnceWith("app-1", "agent", tab);
  expect(install).not.toHaveBeenCalled(); expect(launch).not.toHaveBeenCalled();
});
it("launches an already installed stopped app without reinstalling it", async () => {
  inventory = { active: [], saved: [{ ...saved, installed_scopes: [tab] }] };
  await mount(); await pickUp(); await release();
  expect(install).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
});
it("supports keyboard pickup, target navigation and drop from the card", async () => {
  await mount();
  const card = host.querySelector<HTMLElement>("[data-dnd-id^='app-card:']")!;
  card.focus();
  await act(async () => card.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " })));
  await act(async () => { vi.runOnlyPendingTimers(); });
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "ArrowLeft", key: "ArrowLeft" })));
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Space", key: " " })));
  expect(launch).toHaveBeenCalledExactlyOnceWith("canvas", tab, "destination");
});
it("leaves apps unchanged when released outside or cancelled with Escape", async () => {
  await mount(); await pickUp(); await release(750, 140);
  await pickUp();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, code: "Escape", key: "Escape" })));
  expect(install).not.toHaveBeenCalled(); expect(launch).not.toHaveBeenCalled(); expect(bind).not.toHaveBeenCalled();
});
it("rolls a new installation back and presents a human sentence if launching fails", async () => {
  launch.mockRejectedValueOnce(new Error("backend_internal_error"));
  await mount(); await pickUp(); await release();
  expect(uninstall).toHaveBeenCalledExactlyOnceWith("canvas", tab);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t move this app. Please try again.");
  expect(host.textContent).not.toContain("backend_internal_error");
  expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
});
