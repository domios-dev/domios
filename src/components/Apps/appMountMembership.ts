import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

/** What the host knows about an app that no live feed lists right now. */
export interface UnlistedAppInput {
  /** The mode of its window entry, if it has one. */
  entryMode: WorkspaceAppWindowMode | null;
  /** It belongs to a mesh peer, whose feeds are not authoritative here. */
  remotePeer: boolean;
  /** A loaded feed of the app's workspace does not list it. */
  absentFromLoadedFeed: boolean;
  /** A loaded feed that lacks it listed it earlier this session: it saw the app close. */
  listedEarlierByThatFeed: boolean;
}

export type UnlistedAppFate =
  | { keep: true; fromEntry: boolean }
  | { keep: false; reason: "closed-in-loaded-feed" | "no-window-entry" };

/**
 * A loaded feed that once listed an app and no longer does saw it close. A docked or floating
 * app such a feed never listed is newer than the feed (a new app, a workspace switch) and stays
 * mounted from its window entry. Mesh peers' apps are never closed by this machine's feeds.
 */
export function unlistedAppFate(input: UnlistedAppInput): UnlistedAppFate {
  if (input.absentFromLoadedFeed && !input.remotePeer) {
    if (!input.listedEarlierByThatFeed && (input.entryMode === "docked" || input.entryMode === "floating")) {
      return { keep: true, fromEntry: true };
    }
    return { keep: false, reason: "closed-in-loaded-feed" };
  }
  if (input.entryMode !== null) return { keep: true, fromEntry: false };
  return { keep: false, reason: "no-window-entry" };
}

/** Which loaded feeds have listed which apps this session; kept after a close so every prune sees it. */
export class FeedListings {
  private readonly byApp = new Map<string, Set<string>>();

  record(workspaceId: string, appIds: Iterable<string>): void {
    for (const appId of appIds) {
      const workspaces = this.byApp.get(appId) ?? new Set<string>();
      workspaces.add(workspaceId);
      this.byApp.set(appId, workspaces);
    }
  }

  listed(appId: string, workspaceId: string): boolean {
    return this.byApp.get(appId)?.has(workspaceId) ?? false;
  }
}

/** The listing key of the feed of every local app, across workspaces. */
export const ALL_APPS_FEED = "*";

/**
 * What the loaded feeds say about an app none of them lists now: its workspace's feed, if
 * loaded, lacks it; the all-apps feed lacks it and counts only if it listed the app before.
 */
export function unlistedAppEvidence(
  listings: FeedListings,
  appId: string,
  workspaceId: string | null,
  workspaceFeedLoaded: boolean,
  allAppsFeedLoaded: boolean,
): Pick<UnlistedAppInput, "absentFromLoadedFeed" | "listedEarlierByThatFeed"> {
  const byWorkspace = workspaceFeedLoaded && workspaceId !== null;
  const byAllApps = allAppsFeedLoaded && listings.listed(appId, ALL_APPS_FEED);
  return {
    absentFromLoadedFeed: byWorkspace || byAllApps,
    listedEarlierByThatFeed: (byWorkspace && listings.listed(appId, workspaceId)) || byAllApps,
  };
}

interface PrunableEntry {
  surfaceKind: string;
  surfaceId: string;
  workspaceId?: string | null;
}

export interface FeedPruneInput {
  entries: Readonly<Record<string, PrunableEntry>>;
  /** Only entries of this workspace; undefined for every app entry. */
  workspaceId?: string;
  feedKey: string;
  feedAppIds: ReadonlySet<string>;
  listings: FeedListings;
  /** Apps whose entries came from the saved layout: they predate this host, so a loaded feed knows them. */
  restoredAppIds: ReadonlySet<string>;
  isRemote: (appId: string) => boolean;
}

/**
 * A feed prunes only what it affirmatively no longer has: an app it lacks and either listed
 * earlier this session or that predates this host. A feed that never saw an app (stale, or
 * scoped differently) cannot remove it. `keep` is the feed's apps plus every other entry.
 */
export interface FeedPrunePlan {
  closed: Set<string>;
  keep: string[];
  /** Why each closed app counted as known to the feed (DEV traces). */
  knownBy: Record<string, "listed" | "restored">;
}

export function feedPrunePlan(input: FeedPruneInput): FeedPrunePlan {
  const closed = new Set<string>();
  const keep = new Set(input.feedAppIds);
  const knownBy: Record<string, "listed" | "restored"> = {};
  for (const entry of Object.values(input.entries)) {
    if (entry.surfaceKind !== "app") continue;
    if (input.workspaceId !== undefined && entry.workspaceId !== input.workspaceId) continue;
    const appId = entry.surfaceId;
    const listed = input.listings.listed(appId, input.feedKey);
    const known = listed || input.restoredAppIds.has(appId);
    if (!input.feedAppIds.has(appId) && known && !input.isRemote(appId)) {
      closed.add(appId);
      knownBy[appId] = listed ? "listed" : "restored";
    } else keep.add(appId);
  }
  return { closed, keep: [...keep], knownBy };
}

export interface MountedSurfaceEntry {
  surfaceKind: string;
  surfaceId: string;
  mode: WorkspaceAppWindowMode;
}

export interface MountedSurfaceAppIdsInput {
  entries: Readonly<Record<string, MountedSurfaceEntry>>;
  activeAppIds: { has(appId: string): boolean };
  /** Currently selected full-tab app, if active; null when no app tab is selected. */
  selectedAppId: string | null;
}

/**
 * Sorted app IDs whose surfaces stay mounted (and subscribed to host events).
 * Docked, floating, and selected full-tab apps stay mounted regardless of navigation readiness or
 * active main view; visibility stays governed separately by `appSurfaceVisible` so nothing paints
 * over the first-run gate, loading screen, or non-workspace views.
 */
export function mountedSurfaceAppIds(input: MountedSurfaceAppIdsInput): string[] {
  const ids = new Set<string>();
  for (const entry of Object.values(input.entries)) {
    if (
      entry.surfaceKind === "app" &&
      (entry.mode === "docked" || entry.mode === "floating") &&
      input.activeAppIds.has(entry.surfaceId)
    ) {
      ids.add(entry.surfaceId);
    }
  }
  if (
    input.selectedAppId !== null &&
    input.activeAppIds.has(input.selectedAppId) &&
    input.entries[input.selectedAppId]?.mode !== "detached"
  ) {
    ids.add(input.selectedAppId);
  }
  return Array.from(ids).sort();
}
