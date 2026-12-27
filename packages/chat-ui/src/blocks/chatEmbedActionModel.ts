// i18n-ignore-file: programmatic JSON-RPC bridge error payloads returned to app iframes
import { formatEmbedActionMessage } from "@codeterm/chat-core";
import type { EmbedAppScope } from "./chatEmbedResolver";

export interface EmbedUserGestureIntent {
  shown: boolean;
  frameFocused: boolean;
  activated: boolean;
}

export function hasEmbedUserGesture(intent: EmbedUserGestureIntent): boolean {
  return intent.shown && intent.frameFocused && intent.activated;
}

export interface EmbedActionContext {
  appSlug: string;
  appTitle: string;
  viewId: string;
  readOnly: boolean;
}

export type EmbedActionOutcome =
  | { ok: true; text: string }
  | { ok: false; error: "read_only" | "gesture_required" | "in_flight" | "invalid_action" | "send_failed"; message: string };

export type EmbedOpenAppOutcome =
  | { ok: true; appId?: string; slug: string; reused?: boolean; handle?: string }
  | { ok: false; error: string; message: string; installHint?: string };

export interface EmbedOpenAppRequest {
  /** Overrides the chat's own scope when the object lives elsewhere. */
  scope?: EmbedAppScope;
  slug: string;
  object: string;
  handle?: string;
  payload?: unknown;
}

/**
 * Pure per-embed action dispatcher with a strict one-in-flight guard (no cooldown timers).
 * Enforces read-only authority and host-observed user activation before sending a tracked
 * owner message or triggering a deep link.
 */
export function createEmbedActionController(deps: {
  sendTrackedMessage: (text: string) => Promise<void>;
  openAppLink?: (req: EmbedOpenAppRequest) => Promise<EmbedOpenAppOutcome>;
}) {
  let actionInFlight = false;
  let openInFlight = false;

  return {
    isActionInFlight(): boolean {
      return actionInFlight;
    },

    async handleBridgeAction(
      context: EmbedActionContext,
      data: Record<string, unknown>,
      intent: EmbedUserGestureIntent,
    ): Promise<EmbedActionOutcome> {
      if (context.readOnly) {
        return { ok: false, error: "read_only", message: "Read-only embed cannot send actions" };
      }
      if (!hasEmbedUserGesture(intent)) {
        return { ok: false, error: "gesture_required", message: "Embed actions require a direct user click" };
      }
      let formatted: string | null = null;
      if (data.type === "domios:action") {
        if (typeof data.action !== "string" || !data.action.trim()) {
          return { ok: false, error: "invalid_action", message: "Action name is required" };
        }
        formatted = formatEmbedActionMessage({
          app: context.appSlug,
          appTitle: context.appTitle,
          view: context.viewId,
          action: data.action,
          payload: data.payload,
        });
      } else if (data.type === "domios:send") {
        const rawText = typeof data.text === "string" ? data.text.trim() : "";
        if (!rawText) {
          return { ok: false, error: "invalid_action", message: "Message text is required" };
        }
        formatted = formatEmbedActionMessage({
          app: context.appSlug,
          appTitle: context.appTitle,
          view: context.viewId,
          action: "message",
          payload: { label: rawText },
        });
      }
      if (!formatted) {
        return { ok: false, error: "invalid_action", message: "Unsupported embed action payload" };
      }
      if (actionInFlight) {
        return { ok: false, error: "in_flight", message: "An action from this embed is already sending" };
      }
      actionInFlight = true;
      try {
        await deps.sendTrackedMessage(formatted);
        return { ok: true, text: formatted };
      } catch (error) {
        return {
          ok: false,
          error: "send_failed",
          message: error instanceof Error ? error.message : "Could not send action to agent",
        };
      } finally {
        actionInFlight = false;
      }
    },

    async handleBridgeOpenApp(
      context: Pick<EmbedActionContext, "readOnly">,
      data: Record<string, unknown>,
      intent: EmbedUserGestureIntent,
    ): Promise<EmbedOpenAppOutcome> {
      if (context.readOnly) {
        return { ok: false, error: "read_only", message: "Read-only embed cannot open apps" };
      }
      if (!hasEmbedUserGesture(intent)) {
        return { ok: false, error: "gesture_required", message: "Opening an app requires a direct user click" };
      }
      if (!deps.openAppLink) {
        return { ok: false, error: "open_app_unavailable", message: "App deep links are unavailable here" };
      }
      const slug = typeof data.slug === "string" ? data.slug.trim() : "";
      const object = typeof data.object === "string" ? data.object.trim() : "";
      if (!slug || !object) {
        return { ok: false, error: "invalid_request", message: "Target app slug and object id are required" };
      }
      const handle = typeof data.handle === "string" && data.handle.trim() ? data.handle.trim() : undefined;
      if (openInFlight) {
        return { ok: false, error: "in_flight", message: "An openApp request is already in progress" };
      }
      openInFlight = true;
      try {
        return await deps.openAppLink({
          slug,
          object,
          ...(handle ? { handle } : {}),
          ...(data.payload !== undefined ? { payload: data.payload } : {}),
        });
      } catch (error) {
        return {
          ok: false,
          error: "open_app_failed",
          message: error instanceof Error ? error.message : "Unable to open app",
        };
      } finally {
        openInFlight = false;
      }
    },
  };
}
