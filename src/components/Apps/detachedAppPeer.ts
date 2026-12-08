import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";

// A pop-out window is a separate webview, so the owning machine travels through shared storage.
export const DETACHED_APP_PEERS_STORAGE_KEY = "codeterm.detachedWorkspaceAppPeers.v1";
const MAX_DETACHED_APP_PEERS = 32;

function readEntries(): [string, string][] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DETACHED_APP_PEERS_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is [string, string] =>
        Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string" && entry[1] !== "",
    );
  } catch {
    return [];
  }
}

export function rememberDetachedAppPeer(appId: string, peerId: string | null): void {
  const others = readEntries().filter(([id]) => id !== appId);
  const next = peerId ? [[appId, peerId], ...others] : others;
  try {
    localStorage.setItem(DETACHED_APP_PEERS_STORAGE_KEY, JSON.stringify(next.slice(0, MAX_DETACHED_APP_PEERS)));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function readDetachedAppPeer(appId: string): string | null {
  return readEntries().find(([id]) => id === appId)?.[1] ?? null;
}

/** The machine that owns a popped-out app, also after the main window has reloaded. */
export function detachedAppOwnerPeer(appId: string): string | null {
  return workspaceAppsSelectionStore.getAppPeer(appId) ?? readDetachedAppPeer(appId);
}
