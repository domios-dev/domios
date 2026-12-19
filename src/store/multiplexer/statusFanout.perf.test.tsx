import { describe, expect, it } from "vitest";
import type { Tab } from "../../lib/types";
import type { ExtendedState } from "./tree";
import { applyStatusDelta } from "./statusDelta";
import { createMuxStateStore } from "./selectorStore";
import {
  appShellStateEqual,
  selectTabAgentTypes,
  selectTabCommunicationNameMap,
  selectTabTitleMap,
} from "./selectors";
import { selectSidebarState, sidebarStateEqual } from "../../components/Sidebar/sidebarState";

function makeDesk(tabCount = 50): ExtendedState {
  const tabs: Record<string, Tab> = {};
  const tabIds: string[] = [];
  for (let i = 0; i < tabCount; i += 1) {
    const id = `tab-${String(i).padStart(2, "0")}`;
    tabIds.push(id);
    tabs[id] = {
      id,
      title: `Agent ${i}`,
      tab_type: "Terminal",
      agent_type: "claude",
      workspace_id: "ws-1",
      agent_state: i < 10
        ? { state: "working", phase: "work", status_line: "Starting", elapsed_ms: 100 }
        : { state: "idle", phase: "work", status_line: "", elapsed_ms: 0 },
    } as Tab;
  }
  return {
    workspaces: [{ id: "ws-1", name: "Main", tabs: tabIds, active_tab_id: tabIds[0] }],
    tabs,
    teams: [],
    active_workspace_id: "ws-1",
    activeTabIds: { "ws-1": tabIds[0] },
    focused_tab_id: tabIds[0],
    notifications: [],
    notificationsLoaded: true,
    toasts: [],
    tabStatuses: Object.fromEntries(tabIds.map((id, i) => [id, i < 10 ? "Working" : "Idle"])),
    generation: 1,
    pendingCloses: [],
    recently_closed: [],
    closed_structures: [],
    storageUnavailable: false,
    muxResyncRequired: false,
  } as unknown as ExtendedState;
}

describe("status fan-out stays O(1) per changed tab on a 50-tab desk", () => {
  it("notifies only the changed tab subscriber and zero focused-tab listeners on status deltas, including batched deltas", () => {
    let state = makeDesk(50);
    const store = createMuxStateStore(() => state);

    const perTabCalls = new Map<string, number>();
    const unsubs: Array<() => void> = [];
    for (const id of Object.keys(state.tabs)) {
      perTabCalls.set(id, 0);
      unsubs.push(store.subscribeTab!(id, () => {
        perTabCalls.set(id, (perTabCalls.get(id) ?? 0) + 1);
      }));
    }
    let focusCalls = 0;
    unsubs.push(store.subscribeFocusedTab!(() => { focusCalls += 1; }));

    // Initial notify establishes baseline lineage + focused tab
    store.notify();
    for (const id of perTabCalls.keys()) perTabCalls.set(id, 0);
    focusCalls = 0;

    // 20 single-tab streaming status deltas across the 10 working agents
    for (let step = 0; step < 20; step += 1) {
      const targetId = `tab-0${step % 10}`;
      state = applyStatusDelta(state, {
        base_generation: state.generation,
        generation: state.generation + 1,
        tab_deltas: {
          [targetId]: {
            fields: {
              last_active_at_ms: 10_000 + step,
              agent_state: {
                state: "working",
                phase: step % 2 === 0 ? "streaming" : "thinking",
                status_line: `Chunk ${step}`,
                elapsed_ms: 1000 + step * 100,
              },
            },
          },
        },
      });
      store.notify();
    }

    let totalTabNotifications = 0;
    let untouchedTabNotifications = 0;
    for (const [id, count] of perTabCalls) {
      totalTabNotifications += count;
      if (Number(id.slice(4)) >= 10) untouchedTabNotifications += count;
    }

    expect(totalTabNotifications).toBe(20);
    expect(untouchedTabNotifications).toBe(0);
    expect(focusCalls).toBe(0);

    // Batched dispatch: two deltas applied before one store.notify() wake BOTH changed tabs and no others
    for (const id of perTabCalls.keys()) perTabCalls.set(id, 0);
    state = applyStatusDelta(state, {
      base_generation: state.generation,
      generation: state.generation + 1,
      tab_deltas: {
        "tab-02": { fields: { agent_state: { state: "working", phase: "streaming", status_line: "Batch A", elapsed_ms: 5000 } } },
      },
    });
    state = applyStatusDelta(state, {
      base_generation: state.generation,
      generation: state.generation + 1,
      tab_deltas: {
        "tab-07": { fields: { agent_state: { state: "working", phase: "thinking", status_line: "Batch B", elapsed_ms: 5100 } } },
      },
    });
    store.notify();

    expect(perTabCalls.get("tab-02")).toBe(1);
    expect(perTabCalls.get("tab-07")).toBe(1);
    let otherBatched = 0;
    for (const [id, count] of perTabCalls) {
      if (id !== "tab-02" && id !== "tab-07") otherBatched += count;
    }
    expect(otherBatched).toBe(0);

    for (const u of unsubs) u();
  });

  it("avoids 50-tab scans in appShellStateEqual, sidebarStateEqual, and title/agentType maps on live deltas while propagating real changes", () => {
    const base = makeDesk(50);
    const baseSidebar = selectSidebarState(base);
    const baseTitles = selectTabTitleMap(base);
    const baseComm = selectTabCommunicationNameMap(base);
    const baseTypes = selectTabAgentTypes(base);

    // Count property reads on the 50-tab map after a live working delta
    let current = base;
    for (let step = 0; step < 10; step += 1) {
      const targetId = `tab-0${step}`;
      const next = applyStatusDelta(current, {
        base_generation: current.generation,
        generation: current.generation + 1,
        tab_deltas: {
          [targetId]: {
            fields: {
              last_active_at_ms: 20_000 + step,
              agent_state: {
                state: "working",
                phase: "streaming",
                status_line: `Line ${step}`,
                elapsed_ms: 2000 + step * 50,
              },
            },
          },
        },
      });

      let tabReads = 0;
      const originalTabs = next.tabs;
      const countedTabs = new Proxy(originalTabs, {
        ownKeys(target) { tabReads += 50; return Reflect.ownKeys(target); },
        get(target, prop, receiver) {
          tabReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      next.tabs = countedTabs;
      expect(appShellStateEqual(current, next)).toBe(true);
      expect(sidebarStateEqual(selectSidebarState(current), selectSidebarState(next))).toBe(true);
      expect(selectTabTitleMap(next)).toBe(baseTitles);
      expect(selectTabCommunicationNameMap(next)).toBe(baseComm);
      expect(selectTabAgentTypes(next)).toBe(baseTypes);
      expect(tabReads).toBe(0);
      next.tabs = originalTabs;
      current = next;
    }

    // Real working -> idle transition propagates to Sidebar while keeping shell & title maps stable
    const settled = applyStatusDelta(current, {
      base_generation: current.generation,
      generation: current.generation + 1,
      tab_deltas: {
        "tab-00": {
          status: "Idle",
          fields: { agent_state: { state: "idle", phase: "work", status_line: "", elapsed_ms: 0 } },
        },
      },
    });
    expect(appShellStateEqual(base, settled)).toBe(true);
    expect(sidebarStateEqual(baseSidebar, selectSidebarState(settled))).toBe(false);
    expect(selectTabTitleMap(settled)).toBe(baseTitles);
    expect(selectTabAgentTypes(settled)).toBe(baseTypes);

    // Real title rename propagates to shell, sidebar, and title maps immediately
    const renamed = applyStatusDelta(settled, {
      base_generation: settled.generation,
      generation: settled.generation + 1,
      tab_deltas: {
        "tab-00": { fields: { title: "Renamed Agent" } },
      },
    });
    expect(appShellStateEqual(settled, renamed)).toBe(false);
    expect(sidebarStateEqual(selectSidebarState(settled), selectSidebarState(renamed))).toBe(false);
    const updatedTitles = selectTabTitleMap(renamed);
    expect(updatedTitles).not.toBe(baseTitles);
    expect(updatedTitles.get("tab-00")).toBe("Renamed Agent");

    // Real agent_type change invalidates selectTabAgentTypes immediately
    const switchedProvider = applyStatusDelta(renamed, {
      base_generation: renamed.generation,
      generation: renamed.generation + 1,
      tab_deltas: {
        "tab-00": { fields: { agent_type: "codex" } },
      },
    });
    const updatedTypes = selectTabAgentTypes(switchedProvider);
    expect(updatedTypes).not.toBe(baseTypes);
    expect(updatedTypes["tab-00"]).toBe("codex");
  });
});
