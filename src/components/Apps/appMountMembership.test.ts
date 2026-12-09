import { describe, expect, it } from "vitest";
import {
  ALL_APPS_FEED,
  FeedListings,
  feedPrunePlan,
  mountedSurfaceAppIds,
  unlistedAppEvidence,
  unlistedAppFate,
  type FeedPruneInput,
  type MountedSurfaceEntry,
  type UnlistedAppInput,
} from "./appMountMembership";
import { updateExtraFeedRecord, type ExtraWorkspaceSnapshot } from "./workspaceAppHostFeeds";
import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

/** An app of workspace W with a window entry, absent from W's loaded feed; no restore gate is involved. */
function fateAfter(listings: FeedListings, entryMode: WorkspaceAppWindowMode, remotePeer = false) {
  const input: UnlistedAppInput = {
    entryMode,
    remotePeer,
    absentFromLoadedFeed: true,
    listedEarlierByThatFeed: listings.listed("X", "W"),
  };
  return unlistedAppFate(input);
}

describe("unlisted app membership", () => {
  it("keeps a fresh floating or docked app its workspace feed has not listed yet", () => {
    const listings = new FeedListings();
    expect(fateAfter(listings, "floating")).toEqual({ keep: true, fromEntry: true });
    expect(fateAfter(listings, "docked")).toEqual({ keep: true, fromEntry: true });
  });

  it("unmounts a floating app once a feed that listed it drops it", () => {
    const listings = new FeedListings();
    listings.record("W", ["X"]);
    expect(fateAfter(listings, "floating")).toEqual({ keep: false, reason: "closed-in-loaded-feed" });
    expect(fateAfter(listings, "docked")).toEqual({ keep: false, reason: "closed-in-loaded-feed" });
  });

  it("does not count another workspace's listing as this feed knowing the app", () => {
    const listings = new FeedListings();
    listings.record("V", ["X"]);
    expect(fateAfter(listings, "floating")).toEqual({ keep: true, fromEntry: true });
  });

  it("drops an app a loaded feed no longer lists when nothing places it", () => {
    expect(fateAfter(new FeedListings(), "full")).toEqual({ keep: false, reason: "closed-in-loaded-feed" });
    expect(
      unlistedAppFate({ entryMode: null, remotePeer: false, absentFromLoadedFeed: false, listedEarlierByThatFeed: false }),
    ).toEqual({ keep: false, reason: "no-window-entry" });
  });

  it("never lets this machine's feeds close a mesh peer's app", () => {
    const listings = new FeedListings();
    listings.record("W", ["X"]);
    expect(fateAfter(listings, "floating", true)).toEqual({ keep: true, fromEntry: false });
  });
});

describe("unlisted app evidence", () => {
  it("lets the all-apps feed close an app only once it listed it", () => {
    const listings = new FeedListings();
    expect(unlistedAppEvidence(listings, "X", null, false, true)).toEqual({
      absentFromLoadedFeed: false,
      listedEarlierByThatFeed: false,
    });
    listings.record(ALL_APPS_FEED, ["X"]);
    expect(unlistedAppEvidence(listings, "X", null, false, true)).toEqual({
      absentFromLoadedFeed: true,
      listedEarlierByThatFeed: true,
    });
  });

  it("reads a loaded workspace feed's listing for the app's own workspace", () => {
    const listings = new FeedListings();
    expect(unlistedAppEvidence(listings, "X", "W", true, false)).toEqual({
      absentFromLoadedFeed: true,
      listedEarlierByThatFeed: false,
    });
    listings.record("W", ["X"]);
    expect(unlistedAppEvidence(listings, "X", "W", true, false).listedEarlierByThatFeed).toBe(true);
  });
});

describe("feed prune plan", () => {
  const entry = (surfaceId: string, workspaceId: string | null = "Probe") => ({ surfaceKind: "app", surfaceId, workspaceId });
  const plan = (overrides: Partial<FeedPruneInput>) =>
    feedPrunePlan({
      entries: { a: entry("old"), b: entry("fresh"), c: entry("elsewhere", "Other"), d: entry("peer") },
      workspaceId: "Probe",
      feedKey: "Probe",
      feedAppIds: new Set(),
      listings: new FeedListings(),
      restoredAppIds: new Set(),
      isRemote: (appId) => appId === "peer",
      ...overrides,
    });

  it("never prunes an app created after the host loaded that a stale feed has not listed", () => {
    const result = plan({ feedAppIds: new Set(["probe-app"]) });
    expect([...result.closed]).toEqual([]);
    expect(result.keep).toEqual(expect.arrayContaining(["probe-app", "old", "fresh", "peer"]));
  });

  it("prunes an app the feed listed earlier, or one restored from the saved layout, once the feed lacks it", () => {
    const listings = new FeedListings();
    listings.record("Probe", ["fresh"]);
    const result = plan({ listings, restoredAppIds: new Set(["old"]) });
    expect([...result.closed].sort()).toEqual(["fresh", "old"]);
    expect(result.keep).toEqual(["peer"]);
  });

  it("keeps what the feed lists, and a mesh peer's app whatever this machine's feed says", () => {
    const listings = new FeedListings();
    listings.record("Probe", ["fresh", "peer"]);
    const result = plan({ listings, feedAppIds: new Set(["fresh"]), restoredAppIds: new Set(["peer"]) });
    expect([...result.closed]).toEqual([]);
  });

  it("spans every workspace's entries for the all-apps feed", () => {
    const listings = new FeedListings();
    listings.record(ALL_APPS_FEED, ["elsewhere"]);
    const result = plan({ workspaceId: undefined, feedKey: ALL_APPS_FEED, listings });
    expect([...result.closed]).toEqual(["elsewhere"]);
  });

  it("keeps a CLI tab-scoped app when its workspace turns extra again after a switch", () => {
    const feedOf = (...ids: string[]): ExtraWorkspaceSnapshot => ({
      active: ids.map((app_id) => ({ app_id }) as ExtraWorkspaceSnapshot["active"][number]),
      loaded: true,
      loading: false,
    });
    const extraPrune = (records: Record<string, ExtraWorkspaceSnapshot>, listings: FeedListings) => {
      const feed = records.Probe;
      if (!feed) return [];
      return [...plan({ feedAppIds: new Set(feed.active.map((app) => app.app_id)), listings }).closed];
    };
    const listings = new FeedListings();
    // Probe was extra once (Other primary) while it held only "old".
    let records = updateExtraFeedRecord({}, "Probe", feedOf("old"));
    // Switch to Probe: its extra feed goes away, and a CLI `--scope tab` open lands there.
    records = updateExtraFeedRecord(records, "Probe", null);
    listings.record("Probe", ["old", "fresh"]);
    // Switch to Other: Probe is extra again; nothing prunes before its own feed reports.
    expect(extraPrune(records, listings)).toEqual([]);
    records = updateExtraFeedRecord(records, "Probe", feedOf("old", "fresh"));
    expect(extraPrune(records, listings)).toEqual([]);
    // The record from Probe's previous extra turn would have closed the new app.
    expect(extraPrune({ Probe: feedOf("old") }, listings)).toEqual(["fresh"]);
  });
});

describe("mounted surface subscription set", () => {
  const appEntry = (surfaceId: string, mode: WorkspaceAppWindowMode): MountedSurfaceEntry => ({
    surfaceKind: "app",
    surfaceId,
    mode,
  });

  it("keeps docked, floating, and selected full-tab apps mounted across placement transitions and reloads", () => {
    const active = new Set(["app-docked", "app-float", "app-tab", "app-detached", "app-idle"]);
    const entries: Record<string, MountedSurfaceEntry> = {
      "app-docked": appEntry("app-docked", "docked"),
      "app-float": appEntry("app-float", "floating"),
      "app-tab": appEntry("app-tab", "full"),
      "app-detached": appEntry("app-detached", "detached"),
      "app-idle": appEntry("app-idle", "full"),
      "tab:t1": { surfaceKind: "tab", surfaceId: "t1", mode: "docked" },
    };

    expect(
      mountedSurfaceAppIds({ entries, activeAppIds: active, selectedAppId: "app-tab" }),
    ).toEqual(["app-docked", "app-float", "app-tab"]);

    // Undocking a docked app into its own tab keeps it in the mounted subscription set.
    const undockedEntries = { ...entries, "app-docked": appEntry("app-docked", "full") };
    expect(
      mountedSurfaceAppIds({ entries: undockedEntries, activeAppIds: active, selectedAppId: "app-docked" }),
    ).toEqual(["app-docked", "app-float"]);

    // Reloading keeps the same app id active and mounted; switching to floating keeps it mounted without selection.
    const floatingEntries = { ...entries, "app-docked": appEntry("app-docked", "floating") };
    expect(
      mountedSurfaceAppIds({ entries: floatingEntries, activeAppIds: active, selectedAppId: null }),
    ).toEqual(["app-docked", "app-float"]);
  });

  it("never mounts detached OS windows, closed apps, or unselected full-tab apps", () => {
    const entries: Record<string, MountedSurfaceEntry> = {
      "app-detached": appEntry("app-detached", "detached"),
      "app-closed": appEntry("app-closed", "docked"),
      "app-unselected": appEntry("app-unselected", "full"),
    };
    const active = new Set(["app-detached", "app-unselected"]);

    expect(
      mountedSurfaceAppIds({ entries, activeAppIds: active, selectedAppId: "app-detached" }),
    ).toEqual([]);
    expect(
      mountedSurfaceAppIds({ entries, activeAppIds: active, selectedAppId: null }),
    ).toEqual([]);
  });
});
