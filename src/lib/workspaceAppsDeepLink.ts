// i18n-ignore-file: programmatic deep-link bridge error payloads returned to app iframes
import {
  resolveAppPeerKey,
  upsertActiveWorkspaceApp,
  type ActiveAppInstance,
  type OpenAppLinkRequest,
  type OpenAppLinkResult,
  type WorkspaceAppMessageEvent,
} from "./workspaceApps";
import { resolveWorkspaceAppsClient } from "./workspaceAppsClient";

export const APP_LAST_PLACEMENT_STORAGE_KEY = "codeterm.workspaceAppLastPlacement.v1";
const MAX_REMEMBERED_PLACEMENTS = 64;
const MAX_PENDING_MESSAGES_PER_APP = 16;
const MAX_DELIVERED_IDS_PER_APP = 64;

export type RememberedAppPlacement = "full" | "docked" | "floating";

export interface PendingAppLinkMessage {
  delivery_id: string;
  app_id: string;
  workspace_id: string;
  handle: string;
  sender_tab_id: string | null;
  sender_tab_title: string | null;
  payload: unknown;
}

type PendingListener = (peerKey: string, appId: string) => void;

const pendingByAppKey = new Map<string, PendingAppLinkMessage[]>();
const deliveredByAppKey = new Map<string, string[]>();
const pendingListeners = new Set<PendingListener>();

function appQueueKey(peerId: string | null | undefined, appId: string): string {
  return `${resolveAppPeerKey(peerId)}:${appId}`;
}

export function hasDeliveredAppMessage(
  peerId: string | null | undefined,
  appId: string,
  deliveryId: string | null | undefined,
): boolean {
  if (!deliveryId) return false;
  const list = deliveredByAppKey.get(appQueueKey(peerId, appId));
  return Boolean(list?.includes(deliveryId));
}

export function markAppMessageDelivered(
  peerId: string | null | undefined,
  appId: string,
  deliveryId: string | null | undefined,
): void {
  if (!deliveryId) return;
  const key = appQueueKey(peerId, appId);
  let list = deliveredByAppKey.get(key);
  if (!list) {
    list = [];
    deliveredByAppKey.set(key, list);
  }
  if (list.includes(deliveryId)) return;
  list.push(deliveryId);
  if (list.length > MAX_DELIVERED_IDS_PER_APP) {
    list.splice(0, list.length - MAX_DELIVERED_IDS_PER_APP);
  }
}

export function enqueuePendingAppLinkMessage(
  peerId: string | null | undefined,
  message: PendingAppLinkMessage,
): boolean {
  if (hasDeliveredAppMessage(peerId, message.app_id, message.delivery_id)) {
    return false;
  }
  const key = appQueueKey(peerId, message.app_id);
  let queue = pendingByAppKey.get(key);
  if (!queue) {
    queue = [];
    pendingByAppKey.set(key, queue);
  }
  if (queue.some((existing) => existing.delivery_id === message.delivery_id)) {
    return false;
  }
  queue.push(message);
  if (queue.length > MAX_PENDING_MESSAGES_PER_APP) {
    queue.splice(0, queue.length - MAX_PENDING_MESSAGES_PER_APP);
  }
  const peerKey = resolveAppPeerKey(peerId);
  for (const listener of pendingListeners) {
    listener(peerKey, message.app_id);
  }
  return true;
}

export function drainPendingAppLinkMessages(
  peerId: string | null | undefined,
  appId: string,
): WorkspaceAppMessageEvent[] {
  const key = appQueueKey(peerId, appId);
  const queue = pendingByAppKey.get(key);
  if (!queue || queue.length === 0) return [];
  pendingByAppKey.delete(key);
  const out: WorkspaceAppMessageEvent[] = [];
  for (const item of queue) {
    if (hasDeliveredAppMessage(peerId, appId, item.delivery_id)) continue;
    markAppMessageDelivered(peerId, appId, item.delivery_id);
    out.push(item);
  }
  return out;
}

export function clearPendingAppLinkMessages(
  peerId: string | null | undefined,
  appId: string,
): void {
  const key = appQueueKey(peerId, appId);
  pendingByAppKey.delete(key);
  deliveredByAppKey.delete(key);
}

export function subscribePendingAppLinkMessages(listener: PendingListener): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

function readPlacementMap(): Record<string, RememberedAppPlacement> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(APP_LAST_PLACEMENT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, RememberedAppPlacement> = {};
    for (const [slug, mode] of Object.entries(parsed as Record<string, unknown>)) {
      if (mode === "full" || mode === "docked" || mode === "floating") {
        out[slug] = mode;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePlacementMap(map: Record<string, RememberedAppPlacement>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const entries = Object.entries(map);
    const bounded =
      entries.length > MAX_REMEMBERED_PLACEMENTS
        ? Object.fromEntries(entries.slice(entries.length - MAX_REMEMBERED_PLACEMENTS))
        : map;
    localStorage.setItem(APP_LAST_PLACEMENT_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function rememberAppPlacement(
  slug: string | null | undefined,
  mode: RememberedAppPlacement,
): void {
  const normalized = slug?.trim().toLowerCase();
  if (!normalized) return;
  const current = readPlacementMap();
  delete current[normalized];
  current[normalized] = mode;
  writePlacementMap(current);
}

export function readRememberedAppPlacement(
  slug: string | null | undefined,
): RememberedAppPlacement | null {
  const normalized = slug?.trim().toLowerCase();
  if (!normalized) return null;
  return readPlacementMap()[normalized] ?? null;
}

export function resolveOpenLinkPlacement(input: {
  currentMode: "full" | "docked" | "floating" | "detached" | undefined;
  rememberedMode: RememberedAppPlacement | null;
}): "keep" | RememberedAppPlacement {
  if (input.currentMode) return "keep";
  return input.rememberedMode ?? "full";
}

export async function openWorkspaceAppLink(
  req: OpenAppLinkRequest,
  peerId?: string | null,
): Promise<OpenAppLinkResult> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (!client.openLink) {
    return {
      ok: false,
      error: "open_app_unavailable",
      message: "App deep links are unavailable in this environment",
    };
  }
  const result = await client.openLink(req);
  if (result.ok) {
    upsertActiveWorkspaceApp(result.instance, peerId);
  }
  return result;
}

export function buildLinkPayloadFromRequest(
  object: string,
  payload?: unknown,
): Record<string, unknown> {
  return payload !== undefined ? { object, payload } : { object };
}

export function resetWorkspaceAppsDeepLinkForTest(): void {
  pendingByAppKey.clear();
  deliveredByAppKey.clear();
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(APP_LAST_PLACEMENT_STORAGE_KEY);
    } catch {
      // Ignore storage errors in tests.
    }
  }
}

export type { ActiveAppInstance };
