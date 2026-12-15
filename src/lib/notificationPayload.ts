import { adoptStoredActions } from "./notificationActions";
import type { Notification, NotificationAnswer } from "./notificationTypes";

function isNotifyLevel(value: unknown): value is NonNullable<Notification["level"]> {
  return value === "verbose" || value === "action_needed" || value === "failure";
}

function isTabCondition(value: unknown): value is NonNullable<Notification["condition"]> {
  return value === "agent_exited"
    || value === "pending_prompt"
    || value === "agent_question"
    || value === "provider_access_lost"
    || value === "provider_turn_error";
}

function adoptAnswer(value: unknown): NotificationAnswer | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!(candidate.asked_from_tab === null || typeof candidate.asked_from_tab === "string")
    || !(candidate.answered === null || typeof candidate.answered === "string")
    || !(candidate.answered_via === undefined || candidate.answered_via === null || typeof candidate.answered_via === "string")
    || typeof candidate.delivered !== "boolean") return undefined;
  return {
    asked_from_tab: candidate.asked_from_tab,
    answered: candidate.answered,
    ...(candidate.answered_via !== undefined ? { answered_via: candidate.answered_via } : {}),
    delivered: candidate.delivered,
    ...(typeof candidate.answered_by === "string" ? { answered_by: candidate.answered_by } : {}),
    ...(typeof candidate.daemon_request === "string" ? { daemon_request: candidate.daemon_request } : {}),
  };
}

function adoptSurfaceOffer(value: unknown): Notification["surface_offer"] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.accept !== "string") return undefined;
  if (candidate.surface === "desktop") return { accept: candidate.accept, surface: "desktop" };
  if (candidate.surface === "channel" && typeof candidate.service === "string") {
    return { accept: candidate.accept, surface: "channel", service: candidate.service };
  }
  return undefined;
}

/** Normalize a wire notification record (live event or remote frame) onto the shared Notification shape. */
export function adoptNotificationPayload(value: unknown): Notification | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Partial<Notification>;
  if (typeof source.id !== "string" || typeof source.title !== "string"
    || (source.severity !== "Info" && source.severity !== "Warning" && source.severity !== "Error")) return null;
  const answer = adoptAnswer(source.answer);
  const surfaceOffer = adoptSurfaceOffer(source.surface_offer);
  return {
    id: source.id,
    tab_id: typeof source.tab_id === "string" ? source.tab_id : null,
    workspace_id: typeof source.workspace_id === "string" ? source.workspace_id : null,
    ...(typeof source.tab_title === "string" ? { tab_title: source.tab_title } : {}),
    ...(typeof source.peer_name === "string" ? { peer_name: source.peer_name } : {}),
    ...(typeof source.target_tab_id === "string" ? { target_tab_id: source.target_tab_id } : {}),
    ...(typeof source.chat_message_id === "string" ? { chat_message_id: source.chat_message_id } : {}),
    title: source.title,
    body: typeof source.body === "string" ? source.body : null,
    severity: source.severity,
    ...(isNotifyLevel(source.level) ? { level: source.level } : {}),
    timestamp: typeof source.timestamp === "number" && Number.isFinite(source.timestamp) ? source.timestamp : Date.now(),
    read: source.read === true,
    actions: adoptStoredActions(source.actions),
    ...(answer ? { answer } : {}),
    ...(typeof source.resolved === "boolean" ? { resolved: source.resolved } : {}),
    ...(surfaceOffer ? { surface_offer: surfaceOffer } : {}),
    ...(typeof source.sticky === "boolean" ? { sticky: source.sticky } : {}),
    ...(isTabCondition(source.condition) ? { condition: source.condition } : {}),
  };
}
