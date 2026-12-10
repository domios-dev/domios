import { useEffect, useState, type MutableRefObject } from "react";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { workspaceAppsSelectionStore } from "../../lib/workspaceAppsSelection";
import { disarmEarlyAppEventCapture } from "./appEarlyEventCapture";
import { nativeSurfaceKey } from "./nativeSurface/nativeSurfaceModel";
import { ALL_APPS_FEED, feedPrunePlan, type FeedListings } from "./appMountMembership";
import type { ExtraWorkspaceSnapshot } from "./workspaceAppHostFeeds";
import { closeWorkspaceAppWindow, markRememberedDetachedState } from "./workspaceAppNativeWindows";
import { traceDockEvent } from "./dockZoneTrace";
import { canPruneWorkspaceApps } from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

interface FeedState {
  active: readonly ActiveAppInstance[];
  loaded: boolean;
  loading: boolean;
}

export interface WorkspaceAppPrunesInput {
  primaryWorkspaceId: string | null;
  primaryPeerId: string | null;
  primaryFeed: FeedState;
  allAppsFeed: FeedState;
  extraWorkspaceIds: readonly string[];
  extraFeeds: Readonly<Record<string, ExtraWorkspaceSnapshot>>;
  feedListingsRef: MutableRefObject<FeedListings>;
  pruneGateOpenRef: MutableRefObject<boolean>;
  flushDetachedBounds: (appId: string) => void;
}

/** What a loaded feed may prune from the layout: only apps it affirmatively no longer has. */
function planFor(
  input: WorkspaceAppPrunesInput,
  workspaceId: string | undefined,
  liveIds: ReadonlySet<string>,
  source: { feed: "primary" | "all-apps" | "extra"; receivedAt?: number },
) {
  const plan = feedPrunePlan({
    entries: workspaceAppWindowStore.get().entries,
    workspaceId,
    feedKey: workspaceId ?? ALL_APPS_FEED,
    feedAppIds: liveIds,
    listings: input.feedListingsRef.current,
    restoredAppIds: workspaceAppWindowStore.getRestoredAppIds(),
    isRemote: (appId) => Boolean(workspaceAppsSelectionStore.getAppPeer(appId)),
  });
  if (plan.closed.size > 0) {
    for (const appId of plan.closed) {
      disarmEarlyAppEventCapture(nativeSurfaceKey(appId, null));
    }
    traceDockEvent({
      cause: "feed-prune",
      feed: source.feed,
      feedKey: workspaceId ?? ALL_APPS_FEED,
      feedSize: liveIds.size,
      feedAgeMs: source.receivedAt === undefined ? null : Date.now() - source.receivedAt,
      closed: plan.knownBy,
    });
  }
  return plan;
}

function liveIdsOf(feed: FeedState): Set<string> {
  return new Set(feed.active.map((item) => item.app_id));
}

/** Window entries of closed apps leave the layout, once the restore gate lets feeds prune. */
export function useWorkspaceAppPrunes(input: WorkspaceAppPrunesInput): void {
  const { primaryWorkspaceId, primaryPeerId, primaryFeed, allAppsFeed, extraWorkspaceIds, extraFeeds } = input;
  const { pruneGateOpenRef, flushDetachedBounds } = input;
  const [pruneGateOpen, setPruneGateOpen] = useState(false);

  const passGate = (feed: FeedState, liveIds: ReadonlySet<string>): boolean => {
    const gate = canPruneWorkspaceApps({
      loaded: feed.loaded,
      loading: feed.loading,
      activeAppIds: Array.from(liveIds),
      restoredAppIds: workspaceAppWindowStore.getRestoredAppIds(),
      hasPruneGateOpened: pruneGateOpenRef.current,
    });
    pruneGateOpenRef.current = gate.nextGateOpen;
    if (gate.nextGateOpen) setPruneGateOpen(true);
    return gate.allowed;
  };

  useEffect(() => {
    if (!primaryWorkspaceId || primaryPeerId || !primaryFeed.loaded || primaryFeed.loading) return;
    const activeIds = liveIdsOf(primaryFeed);
    if (!passGate(primaryFeed, activeIds)) return;
    const plan = planFor(input, primaryWorkspaceId, activeIds, { feed: "primary" });
    const allLiveIds = liveIdsOf(allAppsFeed);
    for (const entry of Object.values(workspaceAppWindowStore.get().entries)) {
      if (
        entry.surfaceKind === "app" &&
        entry.mode === "detached" &&
        entry.workspaceId === primaryWorkspaceId &&
        plan.closed.has(entry.surfaceId) &&
        !allLiveIds.has(entry.surfaceId)
      ) {
        flushDetachedBounds(entry.surfaceId);
        markRememberedDetachedState(entry.surfaceId, false);
        void closeWorkspaceAppWindow(entry.surfaceId);
      }
    }
    workspaceAppWindowStore.pruneWorkspaceApps(primaryWorkspaceId, plan.keep);
  }, [primaryWorkspaceId, primaryPeerId, primaryFeed.active, primaryFeed.loaded, primaryFeed.loading, flushDetachedBounds]);

  useEffect(() => {
    if (!allAppsFeed.loaded || allAppsFeed.loading) return;
    const allLiveIds = liveIdsOf(allAppsFeed);
    if (!passGate(allAppsFeed, allLiveIds)) return;
    const primaryLiveIds = primaryPeerId ? new Set<string>() : liveIdsOf(primaryFeed);
    const plan = planFor(input, undefined, allLiveIds, { feed: "all-apps" });
    for (const entry of Object.values(workspaceAppWindowStore.get().entries)) {
      if (entry.surfaceKind !== "app" || !plan.closed.has(entry.surfaceId)) continue;
      if (entry.workspaceId === primaryWorkspaceId && primaryLiveIds.has(entry.surfaceId)) continue;
      if (entry.mode === "detached") {
        flushDetachedBounds(entry.surfaceId);
        markRememberedDetachedState(entry.surfaceId, false);
        workspaceAppWindowStore.removeApp(entry.surfaceId);
        void closeWorkspaceAppWindow(entry.surfaceId);
      } else if (entry.mode === "docked" && !entry.workspaceId) {
        workspaceAppWindowStore.removeApp(entry.surfaceId);
      }
    }
  }, [allAppsFeed.active, allAppsFeed.loaded, allAppsFeed.loading, primaryFeed.active, primaryPeerId, primaryWorkspaceId, flushDetachedBounds]);

  // Runs again when the gate opens: an extra feed that loaded before it would otherwise wait for its next change.
  useEffect(() => {
    if (!pruneGateOpen) return;
    for (const wsId of extraWorkspaceIds) {
      const feed = extraFeeds[wsId];
      if (!feed || !feed.loaded || feed.loading) continue;
      const plan = planFor(input, wsId, liveIdsOf(feed), { feed: "extra", receivedAt: feed.receivedAt });
      workspaceAppWindowStore.pruneWorkspaceApps(wsId, plan.keep);
    }
  }, [extraWorkspaceIds, extraFeeds, pruneGateOpen]);
}
