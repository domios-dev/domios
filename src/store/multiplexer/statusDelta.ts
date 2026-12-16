import type { Tab, TabStatus } from "../../lib/types";
import type { ExtendedState } from "./tree";
import { sameJson } from "../../lib/sameJson";
import {
  hydrateRuntimeConfig,
  hydrateRuntimeState,
  type SnapshotRuntimeAssets,
  type WireAgentRuntimeConfig,
  type WireAgentRuntimeState,
} from "../../lib/muxRuntimeAssets";
import { recordStatusDelta, sameSidebarAgentState } from "./stateRevisions";

export interface MuxTabDeltaEntry {
  fields?: Record<string, unknown>;
  removed?: string[];
  status?: TabStatus | null;
}

export interface MuxLegacyStatusDelta {
  generation: number;
  base_generation: number;
  status_deltas: Record<string, { status: TabStatus | null; agent_state: Tab["agent_state"] }>;
}

export interface MuxTabDelta {
  generation: number;
  base_generation: number;
  tab_deltas: Record<string, MuxTabDeltaEntry>;
  runtime_assets?: SnapshotRuntimeAssets;
}

export type MuxStatusDelta = MuxLegacyStatusDelta | MuxTabDelta;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

export function isMuxStatusDelta(payload: unknown): payload is MuxStatusDelta {
  if (!isPlainObject(payload)) return false;
  if (!Number.isSafeInteger(payload.generation) || !Number.isSafeInteger(payload.base_generation)) {
    return false;
  }
  return isPlainObject(payload.status_deltas) || isPlainObject(payload.tab_deltas);
}

export function statusDeltaAction(generation: number | undefined, delta: MuxStatusDelta): "ignore" | "apply" | "refresh" {
  if (generation !== undefined && delta.generation <= generation) return "ignore";
  return generation !== undefined && generation === delta.base_generation && delta.generation > delta.base_generation
    ? "apply" : "refresh";
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

const REMOTE_CONTROLLER_FIELDS: ReadonlySet<string> = new Set([
  "remote_peer_id",
  "parent_tab_id",
  "title",
  "workspace_id",
  "team_id",
]);

const SURFACE_FIELDS: ReadonlySet<string> = new Set([
  "remote_peer_id",
  "backing",
  "tab_type",
]);

export function applyStatusDelta(state: ExtendedState, delta: MuxStatusDelta): ExtendedState {
  if (state.generation !== delta.base_generation) {
    return state.muxResyncRequired ? state : { ...state, muxResyncRequired: true };
  }
  if (delta.generation <= delta.base_generation) return state;
  let tabs = state.tabs;
  let statuses = state.tabStatuses;
  const changedTabIds: string[] = [];
  let shellChanged = Math.min(state.generation, 1) !== Math.min(delta.generation, 1);
  let sidebarChanged = false;
  let titlesChanged = false;
  let agentTypesChanged = false;
  let surfacesChanged = false;
  let remoteControllersChanged = false;

  const noteFieldChange = (key: string, prevTab: Tab, nextValue: unknown) => {
    if (key === "last_active_at_ms") return;
    if (key === "agent_state") {
      if (!sameSidebarAgentState(prevTab.agent_state, nextValue as Tab["agent_state"])) {
        sidebarChanged = true;
      }
      return;
    }
    shellChanged = true;
    sidebarChanged = true;
    if (key === "title" || key === "team_id") titlesChanged = true;
    if (key === "agent_type") agentTypesChanged = true;
    if (SURFACE_FIELDS.has(key)) surfacesChanged = true;
    if (REMOTE_CONTROLLER_FIELDS.has(key)) remoteControllersChanged = true;
  };

  if ("tab_deltas" in delta && isPlainObject(delta.tab_deltas)) {
    const assets = isPlainObject(delta.runtime_assets) ? delta.runtime_assets : undefined;
    for (const [id, change] of Object.entries(delta.tab_deltas)) {
      const tab = tabs[id];
      if (!tab || state.pendingCloses.includes(id) || !isPlainObject(change)) continue;
      let tabChanged = false;
      if (Object.prototype.hasOwnProperty.call(change, "status")) {
        const nextStatus: TabStatus | null = change.status === null ? null : (change.status as TabStatus);
        if ((nextStatus === null && id in statuses) || (nextStatus !== null && statuses[id] !== nextStatus)) {
          if (statuses === state.tabStatuses) statuses = { ...statuses };
          if (nextStatus === null) delete statuses[id];
          else statuses[id] = nextStatus;
          sidebarChanged = true;
          tabChanged = true;
        }
      }
      let nextTab: Record<string, unknown> | null = null;
      const ensureTab = () => (nextTab ??= { ...(tab as unknown as Record<string, unknown>) });
      if (isPlainObject(change.fields)) {
        for (const [key, rawValue] of Object.entries(change.fields)) {
          if (isUnsafeKey(key)) continue;
          let value = rawValue;
          if (assets) {
            if (key === "agent_runtime_state" && isPlainObject(value)) {
              value = hydrateRuntimeState(value as unknown as WireAgentRuntimeState, assets);
            } else if (key === "agent_runtime_config" && isPlainObject(value)) {
              value = hydrateRuntimeConfig(value as unknown as WireAgentRuntimeConfig, assets);
            }
          }
          const prev = (tab as unknown as Record<string, unknown>)[key];
          if (!sameJson(prev, value)) {
            ensureTab()[key] = value;
            noteFieldChange(key, tab, value);
          }
        }
      }
      if (Array.isArray(change.removed)) {
        for (const key of change.removed) {
          if (typeof key !== "string" || isUnsafeKey(key)) continue;
          if (Object.prototype.hasOwnProperty.call(nextTab ?? tab, key)) {
            delete ensureTab()[key];
            noteFieldChange(key, tab, undefined);
          }
        }
      }
      if (nextTab !== null) {
        if (tabs === state.tabs) tabs = { ...tabs };
        tabs[id] = nextTab as unknown as Tab;
        tabChanged = true;
      }
      if (tabChanged) changedTabIds.push(id);
    }
    const nextState: ExtendedState = { ...state, generation: delta.generation, tabs, tabStatuses: statuses };
    return recordStatusDelta(state, nextState, {
      changedTabIds,
      shell: shellChanged,
      sidebar: sidebarChanged,
      titles: titlesChanged,
      agentTypes: agentTypesChanged,
      surfaces: surfacesChanged,
      remoteControllers: remoteControllersChanged,
    });
  }

  if ("status_deltas" in delta && isPlainObject(delta.status_deltas)) {
    for (const [id, change] of Object.entries(delta.status_deltas)) {
      const tab = tabs[id];
      if (!tab || state.pendingCloses.includes(id)) continue;
      let tabChanged = false;
      if ((change.status === null && id in statuses) || (change.status !== null && statuses[id] !== change.status)) {
        if (statuses === state.tabStatuses) statuses = { ...statuses };
        if (change.status === null) delete statuses[id];
        else statuses[id] = change.status;
        sidebarChanged = true;
        tabChanged = true;
      }
      if (!sameJson(tab.agent_state, change.agent_state)) {
        if (tabs === state.tabs) tabs = { ...tabs };
        tabs[id] = { ...tab, agent_state: change.agent_state };
        if (!sameSidebarAgentState(tab.agent_state, change.agent_state)) {
          sidebarChanged = true;
        }
        tabChanged = true;
      }
      if (tabChanged) changedTabIds.push(id);
    }
  }
  const nextState: ExtendedState = { ...state, generation: delta.generation, tabs, tabStatuses: statuses };
  return recordStatusDelta(state, nextState, {
    changedTabIds,
    shell: shellChanged,
    sidebar: sidebarChanged,
    titles: titlesChanged,
    agentTypes: agentTypesChanged,
    surfaces: surfacesChanged,
    remoteControllers: remoteControllersChanged,
  });
}
