import type { WorkspaceAppWindowMode } from "./workspaceAppWindowModel";

/** What the host knows about an app that no live feed lists right now. */
export interface UnlistedAppInput {
  /** The mode of its window entry, if it has one. */
  entryMode: WorkspaceAppWindowMode | null;
  /** It belongs to a mesh peer, whose feeds are not authoritative here. */
  remotePeer: boolean;
  /** A loaded feed of the app's workspace does not list it. */
  absentFromLoadedFeed: boolean;
}

export type UnlistedAppFate =
  | { keep: true; fromEntry: boolean }
  | { keep: false; reason: "closed-in-loaded-feed" | "no-window-entry" };

/**
 * A docked or floating app stays mounted from its persisted window entry and last known
 * instance: feeds lag behind (a new app, a workspace switch), and the gated prunes remove the
 * entry of an app that really closed. Other apps leave once a loaded feed no longer lists them.
 */
export function unlistedAppFate(input: UnlistedAppInput): UnlistedAppFate {
  if (input.entryMode === "docked" || input.entryMode === "floating") {
    return { keep: true, fromEntry: input.absentFromLoadedFeed && !input.remotePeer };
  }
  if (input.absentFromLoadedFeed && !input.remotePeer) return { keep: false, reason: "closed-in-loaded-feed" };
  if (input.entryMode !== null) return { keep: true, fromEntry: false };
  return { keep: false, reason: "no-window-entry" };
}
