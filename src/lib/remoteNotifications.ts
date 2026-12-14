import { cleanMachineName } from "./machineIdentity";
import { invoke } from "./bridge";
import type { Notification } from "./types";
import type { AnswerResult } from "./notificationAnswerSend";
import type { RemoteNotificationOrigin } from "./notificationTypes";
import { adoptNotificationPayload } from "./notificationPayload";
import { parseCompositeTabId } from "./remoteTabTransport";

export type RemoteNotificationAction = "read" | "delete" | "resolve" | "answer";

export function remoteNotificationId(peerId: string, sourceId: string): string {
  requireRoutePart(peerId, "installation");
  requireRoutePart(sourceId, "notification");
  return "remote-notification/" + encodeURIComponent(peerId) + "/" + encodeURIComponent(sourceId);
}

export function remoteNotificationRoute(notification: Pick<Notification, "id" | "tab_id" | "remote_origin">): RemoteNotificationOrigin | null {
  const origin = notification.remote_origin;
  if (!isRemoteOrigin(origin)) return null;
  if (!origin.peerId.trim() || !origin.sourceId.trim()) return null;
  if (notification.id !== tryRemoteNotificationId(origin.peerId, origin.sourceId)) return null;
  if (notification.tab_id != null) {
    if (typeof notification.tab_id !== "string") return null;
    const tab = parseCompositeTabId(notification.tab_id);
    if (!tab || tab.peerId !== origin.peerId) return null;
  }
  return origin;
}

export function projectRemoteNotification(peerId: string, peerName: string, source: Notification): Notification {
  requireRoutePart(peerId, "installation");
  const sourceId = requireRoutePart(source.id, "notification");
  const adopted = adoptNotificationPayload(source);
  if (!adopted) throw new Error("Remote notification payload is invalid");
  const machine = cleanMachineName(peerName, peerId) ?? "Machine";
  return {
    ...adopted,
    id: remoteNotificationId(peerId, sourceId),
    tab_id: compositeTabId(peerId, source.tab_id),
    workspace_id: null,
    target_tab_id: compositeTabId(peerId, source.target_tab_id),
    peer_name: machine,
    remote_origin: { peerId, sourceId, peerName: machine },
  };
}

export async function loadRemoteNotifications(peerId: string, signal?: AbortSignal): Promise<Notification[]> {
  requireRoutePart(peerId, "installation");
  const rows = await invoke<unknown>("mesh_peer_notifications_list", { peerId, signal });
  return Array.isArray(rows) ? rows as Notification[] : [];
}

export async function readRemoteNotification(notification: Notification): Promise<void> {
  await actOnRemoteNotification(notification, "read");
}

export async function deleteRemoteNotification(notification: Notification): Promise<void> {
  await actOnRemoteNotification(notification, "delete");
}

export async function resolveRemoteNotification(notification: Notification): Promise<void> {
  await actOnRemoteNotification(notification, "resolve");
}

export function answerRemoteNotification(notification: Notification, label: string): Promise<AnswerResult> {
  return actOnRemoteNotification(notification, "answer", label);
}

export function remoteNotificationFromPayload(peerId: string, peerName: string, value: unknown): Notification | null {
  const adopted = adoptNotificationPayload(value);
  if (!adopted) return null;
  try {
    return projectRemoteNotification(peerId, peerName, adopted);
  } catch {
    return null;
  }
}

async function actOnRemoteNotification(
  notification: Notification,
  action: RemoteNotificationAction,
  label?: string,
): Promise<AnswerResult> {
  const origin = remoteNotificationRoute(notification);
  if (!origin) throw new Error("Remote notification origin is missing or invalid");
  if (action === "answer" && !label?.trim()) throw new Error("Notification answer label is required");
  return invoke<AnswerResult>("mesh_peer_notification_action", {
    peerId: origin.peerId,
    sourceId: origin.sourceId,
    notificationAction: action,
    ...(action === "answer" ? { label } : {}),
  });
}

function compositeTabId(peerId: string, tabId: string | null | undefined): string | null {
  if (!tabId) return null;
  const candidate = "mesh:" + peerId + "/" + tabId;
  return parseCompositeTabId(candidate)?.peerId === peerId ? candidate : null;
}

function requireRoutePart(value: string, label: string): string {
  if (!value.trim()) throw new Error("Remote notification " + label + " is required");
  return value;
}

function tryRemoteNotificationId(peerId: string, sourceId: string): string | null {
  try {
    return remoteNotificationId(peerId, sourceId);
  } catch {
    return null;
  }
}

function isRemoteOrigin(value: unknown): value is RemoteNotificationOrigin {
  if (typeof value !== "object" || value === null) return false;
  const origin = value as Partial<RemoteNotificationOrigin>;
  return typeof origin.peerId === "string"
    && typeof origin.sourceId === "string"
    && typeof origin.peerName === "string";
}
