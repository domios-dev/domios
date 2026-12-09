import { decodeEntityKey, type EntityCardHost, type EntityCardState, type EntityKind, type EntityRef } from "@codeterm/chat-ui";
import type { PlanView as Plan } from "../../components/Canvas/planProjection";
import type { PlanIndexEntry } from "../../components/Canvas/plansApi";
import { partitionTeamMembers, effectiveTeamId } from "../../components/Sidebar/workspaceTeamModel";
import { peerMentionTabs, type MentionPeerInventory } from "../mentionSources/peerTabs";
import { parseCompositeTabId } from "../remoteTabTransport";
import { selectTeamStaffingManager } from "../teamActions";
import type { ActiveAppInstance, SavedWorkspaceApp, WorkspaceAppsSnapshot } from "../workspaceAppsTypes";
import type { MultiplexerState, TabStatus } from "../types";
import { resolveTabRef } from "./agentBlockState";
import {
  entityCardState, findApp, peerEntityCardState, peerEntitySnapshot, planFacts, resolveEntityPeer, scopeEntityRef, teamPlan,
  type EntitySnapshot, type PeerEntityData,
} from "./entityCardState";
import type { PlansSnapshot } from "./tasksBlockHost";
import type { ValueFeed } from "./valueFeed";

type MuxSnapshot = Pick<MultiplexerState, "tabs" | "workspaces" | "teams"> & { tabStatuses?: Record<string, TabStatus> };
type FoundApp = { active?: ActiveAppInstance; saved?: SavedWorkspaceApp };

export interface EntityCardNavigation {
  openTeam(target: { workspaceId: string; teamId: string; managerTabId: string | null; planId?: string; board: boolean }): void;
  openPlan(planId: string, board: boolean): void;
  openWorkspace(workspaceId: string): void;
  openApp(app: FoundApp, peerId?: string): void | Promise<void>;
  /** Also takes a paired machine's tab by its `mesh:` id and that machine's workspace id. */
  selectTab(workspaceId: string, tabId: string): void;
  openPeerTeam(target: { peerId: string; teamId: string; name: string; planId?: string; board: boolean }): void;
  openPeerWorkspace(peerId: string, machine: string): void;
}

/** One plan on a paired machine changed, its whole list may have, or its connection was replaced and what was read no longer holds. */
export type PeerPlansChange = { kind: "plan"; planId: string; deleted: boolean } | { kind: "reload" } | { kind: "invalidated" };

/** Paired machines, read through the routes remote tabs and Teams already use. */
export interface EntityPeerSources {
  inventory: ValueFeed<MentionPeerInventory>;
  readPlans(peerId: string, signal: AbortSignal): Promise<readonly Plan[]>;
  readPlan(peerId: string, planId: string, signal: AbortSignal): Promise<Plan>;
  observePlans(peerId: string, changed: (change: PeerPlansChange) => void): () => void;
  apps: { read(peerId: string): WorkspaceAppsSnapshot; subscribe(peerId: string, listener: () => void): () => void };
}

export interface EntityCardSources {
  mux: { getState(): MuxSnapshot; subscribe(listener: () => void): () => void };
  plans: ValueFeed<PlansSnapshot>;
  planIndex: ValueFeed<readonly PlanIndexEntry[]>;
  apps: { read(): WorkspaceAppsSnapshot; subscribe(listener: () => void): () => void };
  peers?: EntityPeerSources;
  providerName(agentType: string): string | null;
  navigate: EntityCardNavigation;
}

interface PeerPlans {
  value: PeerEntityData["plans"];
  holders: number;
  controller: AbortController | null;
  queued: boolean;
  patches: Map<string, AbortController>;
  stop(): void;
}
interface PeerHold { ref: EntityRef; peerId: string | null; release(): void }

const NO_PLANS: PeerEntityData["plans"] = { plans: [], loaded: false, error: null };

function managerOf(snapshot: EntitySnapshot, teamId: string): string | null {
  const members = Object.values(snapshot.tabs).filter((tab) => effectiveTeamId(tab) === teamId).map((tab, index) => ({ tab, index }));
  return selectTeamStaffingManager(partitionTeamMembers(members).managers.map((member) => member.tab));
}

/** Entity cards read the mux, plan and app stores live, a paired machine's through its mesh route; Open uses the sidebar rows' navigation. */
export function createEntityCardHost(sources: EntityCardSources): EntityCardHost {
  const { peers, navigate } = sources;
  const states = new Map<string, EntityCardState>();
  const listeners = new Set<() => void>();
  const peerPlans = new Map<string, PeerPlans>();
  const holds = new Set<PeerHold>();
  let stopInventory: (() => void) | null = null;
  let peerRevision = 0;
  let cachedInputs: readonly unknown[] = [];
  const peerChanged = () => {
    peerRevision += 1;
    for (const listener of [...listeners]) listener();
  };

  const local = (): EntitySnapshot => {
    const mux = sources.mux.getState();
    const plans = sources.plans.get();
    const apps = sources.apps.read();
    const inputs = [mux.tabs, mux.tabStatuses, mux.teams, mux.workspaces, plans, sources.planIndex.get(), apps, peers?.inventory.get(), peerRevision];
    if (inputs.some((input, index) => input !== cachedInputs[index])) {
      cachedInputs = inputs;
      states.clear();
    }
    return {
      tabs: mux.tabs, statuses: mux.tabStatuses, teams: mux.teams ?? [], workspaces: mux.workspaces,
      plans: plans.plans, plansLoaded: plans.loaded, planIndex: sources.planIndex.get(),
      apps, providerName: sources.providerName,
    };
  };
  const peerData = (peerId: string): PeerEntityData => ({
    plans: peerPlans.get(peerId)?.value ?? NO_PLANS,
    apps: peers?.apps.read(peerId) ?? { active: [], saved: [], loaded: false },
  });

  const cancelPatches = (entry: PeerPlans) => {
    for (const patch of entry.patches.values()) patch.abort();
    entry.patches.clear();
  };
  const loadPlans = (peerId: string, entry: PeerPlans) => {
    if (!peers) return;
    if (entry.controller) {
      entry.queued = true;
      return;
    }
    // The list read supersedes any single-plan patch in flight.
    cancelPatches(entry);
    const controller = new AbortController();
    entry.controller = controller;
    const settle = (value: PeerEntityData["plans"]) => {
      if (entry.controller !== controller) return;
      entry.controller = null;
      entry.value = value;
      peerChanged();
      if (entry.queued) {
        entry.queued = false;
        loadPlans(peerId, entry);
      }
    };
    peers.readPlans(peerId, controller.signal).then(
      (plans) => settle({ plans, loaded: true, error: null }),
      (cause: unknown) => settle({ plans: [], loaded: true, error: cause instanceof Error ? cause.message : String(cause) }),
    );
  };
  // A Team card may gain any new plan; a plan card only cares about its own.
  const shownOn = (peerId: string, entry: PeerPlans, planId: string) => entry.value.plans.some((plan) => plan.id === planId)
    || [...holds].some((hold) => hold.peerId === peerId && (hold.ref.kind === "team" || (hold.ref.kind === "plan" && hold.ref.id === planId)));
  const patchPlan = (peerId: string, entry: PeerPlans, planId: string, deleted: boolean) => {
    if (!peers || !shownOn(peerId, entry, planId)) return;
    if (entry.controller || !entry.value.loaded) return loadPlans(peerId, entry);
    entry.patches.get(planId)?.abort();
    entry.patches.delete(planId);
    const replace = (plan?: Plan) => {
      const rest = entry.value.plans.filter((candidate) => candidate.id !== planId);
      entry.value = { ...entry.value, plans: plan ? [...rest, plan] : rest };
      peerChanged();
    };
    if (deleted) return replace();
    const controller = new AbortController();
    entry.patches.set(planId, controller);
    const settled = () => entry.patches.get(planId) === controller && entry.patches.delete(planId);
    peers.readPlan(peerId, planId, controller.signal).then(
      (plan) => { if (settled()) replace(plan); },
      () => { if (settled()) loadPlans(peerId, entry); },
    );
  };
  const holdPlans = (peerId: string): (() => void) => {
    if (!peers) return () => {};
    let entry = peerPlans.get(peerId);
    if (!entry) {
      const created: PeerPlans = { value: NO_PLANS, holders: 0, controller: null, queued: false, patches: new Map(), stop: () => {} };
      created.stop = peers.observePlans(peerId, (change) => {
        if (change.kind === "plan") return patchPlan(peerId, created, change.planId, change.deleted);
        if (change.kind === "reload") return loadPlans(peerId, created);
        created.controller?.abort();
        created.controller = null;
        created.queued = false;
        cancelPatches(created);
        created.value = NO_PLANS;
        peerChanged();
      });
      peerPlans.set(peerId, created);
      loadPlans(peerId, created);
      entry = created;
    }
    const held = entry;
    held.holders += 1;
    return () => {
      held.holders -= 1;
      if (held.holders > 0) return;
      held.stop();
      held.controller?.abort();
      cancelPatches(held);
      peerPlans.delete(peerId);
    };
  };
  const holdPeer = (peerId: string, kind: EntityKind): (() => void) => {
    if (kind === "app") return peers?.apps.subscribe(peerId, peerChanged) ?? (() => {});
    return kind === "workspace" ? () => {} : holdPlans(peerId);
  };
  // A machine named by `peer=` may only resolve once the paired inventory arrives.
  const syncHolds = () => {
    if (!peers) return;
    for (const hold of holds) {
      const found = resolveEntityPeer(peers.inventory.get(), hold.ref.peer ?? "");
      const peerId = "peer" in found ? found.peer.peerId : null;
      if (peerId === hold.peerId) continue;
      hold.release();
      hold.peerId = peerId;
      hold.release = peerId ? holdPeer(peerId, hold.ref.kind) : () => {};
    }
  };
  const retainPeer = (ref: EntityRef): (() => void) => {
    if (!peers) return () => {};
    const hold: PeerHold = { ref, peerId: null, release: () => {} };
    holds.add(hold);
    stopInventory ??= peers.inventory.subscribe(syncHolds);
    syncHolds();
    return () => {
      hold.release();
      holds.delete(hold);
      if (holds.size) return;
      stopInventory?.();
      stopInventory = null;
    };
  };

  const openOnPeer = (ref: EntityRef, board: boolean): void | Promise<void> => {
    if (!peers) return;
    const inventory = peers.inventory.get();
    const found = resolveEntityPeer(inventory, ref.peer ?? "");
    if ("reason" in found) return Promise.reject(new Error(found.reason));
    const peerId = found.peer.peerId;
    const snapshot = peerEntitySnapshot(peerId, inventory, peerData(peerId), sources.providerName);
    const openTeam = (teamId: string | null, planId: string | undefined): boolean => {
      const team = snapshot.teams.find((candidate) => candidate.id === teamId);
      if (!team) return false;
      navigate.openPeerTeam({ peerId, teamId: team.id, name: team.name?.trim() || teamPlan(team.id, snapshot)?.title || "Team", planId, board });
      return true;
    };
    switch (ref.kind) {
      case "team":
        openTeam(ref.id, teamPlan(ref.id, snapshot)?.id);
        return;
      case "plan":
        // A paired machine shows a plan only inside its Team.
        if (!openTeam(planFacts(ref.id, snapshot)?.teamId ?? null, ref.id)) return Promise.reject(new Error(`Open this plan on ${found.name}.`));
        return;
      case "workspace": return navigate.openPeerWorkspace(peerId, found.name);
      case "app": {
        const app = findApp(ref.id, snapshot.apps);
        return app && app !== "ambiguous" ? navigate.openApp(app, peerId) : undefined;
      }
    }
  };

  return {
    scope: scopeEntityRef,
    binding: {
      subscribe(listener) {
        listeners.add(listener);
        const stops = [sources.mux.subscribe(listener), sources.plans.subscribe(listener), sources.planIndex.subscribe(listener)];
        if (peers) stops.push(peers.inventory.subscribe(listener));
        return () => {
          listeners.delete(listener);
          stops.forEach((stop) => stop());
        };
      },
      // Only app cards watch the app list; only a paired machine's cards read it remotely.
      retain(key) {
        const ref = decodeEntityKey(key);
        if (ref?.peer) return retainPeer(ref);
        return ref?.kind === "app" ? sources.apps.subscribe(() => [...listeners].forEach((listener) => listener())) : () => {};
      },
      read(key) {
        const current = local();
        let state = states.get(key);
        if (!state) {
          const ref = decodeEntityKey(key);
          state = !ref ? { kind: "missing" }
            : ref.peer && peers ? peerEntityCardState(ref, peers.inventory.get(), peerData, sources.providerName)
            : entityCardState(ref, current);
          states.set(key, state);
        }
        return state;
      },
      refresh: () => {},
    },
    open(key, target) {
      const ref = decodeEntityKey(key);
      if (!ref) return;
      const board = target === "board";
      if (ref.peer) return openOnPeer(ref, board);
      const current = local();
      const openTeam = (teamId: string | null, planId: string | undefined): boolean => {
        const team = current.teams.find((candidate) => candidate.id === teamId);
        if (!team) return false;
        navigate.openTeam({ workspaceId: team.workspace_id, teamId: team.id, managerTabId: managerOf(current, team.id), planId, board });
        return true;
      };
      switch (ref.kind) {
        case "team":
          openTeam(ref.id, teamPlan(ref.id, current)?.id);
          return;
        case "plan":
          // A plan's board lives in its Team's view; a teamless plan opens in full instead.
          if (!board || !openTeam(planFacts(ref.id, current)?.teamId ?? null, ref.id)) navigate.openPlan(ref.id, board);
          return;
        case "workspace": return navigate.openWorkspace(ref.id);
        case "app": {
          const found = findApp(ref.id, current.apps);
          return found && found !== "ambiguous" ? navigate.openApp(found) : undefined;
        }
      }
    },
    openMember(tabId) {
      const { tabs, workspaces } = sources.mux.getState();
      const tab = resolveTabRef(tabs, tabId);
      const workspaceId = tab && (workspaces.find((workspace) => workspace.tabs.includes(tab.id))?.id ?? tab.workspace_id);
      if (tab && workspaceId) return navigate.selectTab(workspaceId, tab.id);
      const remote = parseCompositeTabId(tabId);
      const row = remote && peers ? peerMentionTabs(peers.inventory.get(), remote.peerId).get(tabId) : undefined;
      if (row) navigate.selectTab(row.workspaceId, tabId);
    },
  };
}
