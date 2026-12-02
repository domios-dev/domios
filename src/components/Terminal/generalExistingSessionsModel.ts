import { selectedDaemonTransport } from "../../lib/daemonRuntime";
import { isGeneralAgent } from "../../lib/roleKind";
import type { MultiplexerState } from "../../lib/types";

export const GENERAL_EXISTING_SESSIONS_DISMISSED_KEY = "codeterm:general-existing-sessions-card-dismissed";
export const GENERAL_EXISTING_SESSIONS_LIMIT = 500;
export const GENERAL_EXISTING_SESSIONS_TITLE = "Bring your existing sessions in";
export const GENERAL_BRING_IN_SESSIONS_LABEL = "Bring in sessions…";
export const GENERAL_EXISTING_SESSIONS_ASK_MESSAGE =
  "Look through my existing agent sessions on this machine and suggest workspaces and teams to set up.";

export interface ProviderSessionCount {
  providerId: string;
  label: string;
  count: number;
}

export interface GeneralExistingSessionsVisibilityInput {
  isGeneralTab: boolean;
  isRemoteTab: boolean;
  isEmptyState: boolean;
  readOnly: boolean;
  dismissed: boolean;
  counts: readonly ProviderSessionCount[];
}

export interface SessionCountHitWire {
  meta?: {
    session_id?: string | null;
    provider?: string | null;
  };
}

export interface SessionCountResponseWire {
  hits?: SessionCountHitWire[];
}

export interface LocalSessionCountTransport {
  json<T>(method: "GET", path: string): Promise<T>;
}

export function totalLocalSessionCount(counts: readonly ProviderSessionCount[]): number {
  let total = 0;
  for (const item of counts) {
    if (Number.isFinite(item.count) && item.count > 0) total += Math.floor(item.count);
  }
  return total;
}

export function shouldShowGeneralExistingSessionsCard(input: GeneralExistingSessionsVisibilityInput): boolean {
  return (
    input.isGeneralTab
    && !input.isRemoteTab
    && input.isEmptyState
    && !input.readOnly
    && !input.dismissed
    && totalLocalSessionCount(input.counts) > 0
  );
}

/** Lasting entry in General's menu and the command palette: stays visible after "Not now", hidden only when no local sessions exist. */
export function shouldShowBringInSessionsEntry(input: {
  isGeneralTab: boolean;
  isRemoteTab: boolean;
  readOnly: boolean;
  counts: readonly ProviderSessionCount[];
}): boolean {
  return input.isGeneralTab && !input.isRemoteTab && !input.readOnly && totalLocalSessionCount(input.counts) > 0;
}

export interface LocalGeneralTarget {
  workspaceId: string;
  tabId: string;
  agentSessionId: string | null;
}

export function findLocalGeneralTarget(
  state: Pick<MultiplexerState, "tabs" | "workspaces">,
): LocalGeneralTarget | null {
  for (const workspace of state.workspaces) {
    for (const id of workspace.tabs) {
      const tab = state.tabs[id];
      if (tab && isGeneralAgent(tab) && !tab.remote_peer_id && !tab.hidden && tab.show_in_tabbar !== false) {
        return { workspaceId: workspace.id, tabId: id, agentSessionId: tab.agent_session_id ?? null };
      }
    }
  }
  return null;
}

export function shortProviderLabel(raw: string): string {
  const trimmed = raw.trim().replace(/\s+Code$/i, "");
  if (trimmed) return trimmed;
  return raw.trim();
}

function defaultProviderLabel(providerId: string): string {
  const trimmed = providerId.trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function summarizeLocalSessionHits(
  hits: readonly SessionCountHitWire[],
  options: {
    excludeSessionId?: string | null;
    resolveLabel?: (providerId: string) => string | undefined;
  } = {},
): ProviderSessionCount[] {
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  const exclude = options.excludeSessionId?.trim() || null;

  for (const hit of hits) {
    const providerId = hit.meta?.provider?.trim();
    const sessionId = hit.meta?.session_id?.trim();
    if (!providerId || !sessionId) continue;
    if (exclude && sessionId === exclude) continue;
    const key = `${providerId}\0${sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([providerId, count]) => {
      const resolved = options.resolveLabel?.(providerId);
      const label = shortProviderLabel(resolved || defaultProviderLabel(providerId));
      return { providerId, label: label || providerId, count };
    })
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));
}

export function formatExistingSessionsSummary(counts: readonly ProviderSessionCount[]): string {
  const active = counts.filter((item) => item.count > 0 && item.label.trim().length > 0);
  const total = totalLocalSessionCount(active);
  if (total === 0) return "";
  const parts = active.map((item) => `${item.count} ${item.label.trim()}`);
  let listing: string;
  if (parts.length === 1) {
    listing = parts[0];
  } else if (parts.length === 2) {
    listing = `${parts[0]} and ${parts[1]}`;
  } else {
    listing = `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  }
  const noun = total === 1 ? "session" : "sessions";
  const pronoun = total === 1 ? "it" : "them";
  return `Found ${listing} ${noun} on this machine. General can review ${pronoun} and suggest workspaces and teams. Nothing changes until you accept.`;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readGeneralExistingSessionsDismissed(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(GENERAL_EXISTING_SESSIONS_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function persistGeneralExistingSessionsDismissed(
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(GENERAL_EXISTING_SESSIONS_DISMISSED_KEY, "1");
  } catch {
    // Restricted storage stays session-only.
  }
}

export async function fetchLocalSessionCounts(options: {
  excludeSessionId?: string | null;
  resolveLabel?: (providerId: string) => string | undefined;
  transport?: LocalSessionCountTransport;
  limit?: number;
} = {}): Promise<ProviderSessionCount[]> {
  const transport = options.transport ?? selectedDaemonTransport;
  const limit = Math.max(1, Math.min(options.limit ?? GENERAL_EXISTING_SESSIONS_LIMIT, GENERAL_EXISTING_SESSIONS_LIMIT));
  const query = new URLSearchParams({ q: "", limit: String(limit), max_snippets: "0" });
  const response = await transport.json<SessionCountResponseWire>("GET", `/api/sessions/search?${query.toString()}`);
  return summarizeLocalSessionHits(response.hits ?? [], {
    excludeSessionId: options.excludeSessionId,
    resolveLabel: options.resolveLabel,
  });
}
