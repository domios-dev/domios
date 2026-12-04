import { apiHost, relayTarget } from "./webApi";
import type { SavedPageSelection } from "../store/multiplexer/pageSelection";

function storageKeys(): { workspace: string; tab: string } {
  let origin = window.location?.origin ?? "local";
  try { origin = apiHost(); } catch {}
  const hostScope = origin === window.location?.origin ? "" : `:${origin}`;
  const peer = relayTarget()?.id;
  const scope = `${hostScope}${peer ? `:${peer}` : ""}`;
  return { workspace: `codeterm.sidebar.selected-workspace${scope}`, tab: `codeterm.sidebar.selected-tab${scope}` };
}

function read(storage: Storage, keys: { workspace: string; tab: string }): SavedPageSelection | null {
  const workspaceId = storage.getItem(keys.workspace);
  return workspaceId ? { workspaceId, tabId: storage.getItem(keys.tab) } : null;
}

function write(storage: Storage, keys: { workspace: string; tab: string }, selection: SavedPageSelection): void {
  storage.setItem(keys.workspace, selection.workspaceId);
  if (selection.tabId) storage.setItem(keys.tab, selection.tabId);
  else storage.removeItem(keys.tab);
}

/** This window's own selection first; a fresh window on the same device starts where that device last was. */
export function loadClientPageSelection(): SavedPageSelection | null {
  const params = new URLSearchParams(window.location.search);
  const workspaceId = params.get("ws");
  if (workspaceId) return { workspaceId, tabId: params.get("tab") };
  const keys = storageKeys();
  for (const storage of [() => window.sessionStorage, () => window.localStorage]) {
    try {
      const saved = read(storage(), keys);
      if (saved) return saved;
    } catch {}
  }
  return null;
}

export function saveClientPageSelection(selection: SavedPageSelection): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("ws", selection.workspaceId);
    if (selection.tabId) url.searchParams.set("tab", selection.tabId);
    else url.searchParams.delete("tab");
    window.history.replaceState(window.history.state, "", url);
  } catch {}
  const keys = storageKeys();
  for (const storage of [() => window.sessionStorage, () => window.localStorage]) {
    try { write(storage(), keys, selection); } catch {}
  }
}
