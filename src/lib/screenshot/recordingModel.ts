import { t } from "../../i18n";
export type NativeRecordingPhase = "recording" | "stopping" | "finished" | "cancelled" | "failed";

/** What the native recorder reports about the one recording this machine can run. */
export interface NativeRecordingUpdate {
  phase: NativeRecordingPhase;
  tabId: string | null;
  path?: string;
  message?: string;
}

export interface RecordingState {
  phase: "idle" | "selecting" | "recording" | "stopped" | "attached" | "cancelled";
}

export type RecordingEvent =
  /** Shortcut, menu row or global hotkey; `tabId` is the chat that would receive the clip. */
  | { type: "toggle"; tabId: string | null }
  | { type: "native"; update: NativeRecordingUpdate }
  /** The selection never opened (permission prompt or a refused start). */
  | { type: "aborted" };

export type RecordingEffect =
  | { type: "select"; tabId: string }
  | { type: "stop" }
  | { type: "attach"; tabId: string | null; path: string }
  | { type: "notice"; message: string }
  | null;

export const IDLE_RECORDING: RecordingState = { phase: "idle" };
export const NO_CHAT_FOR_RECORDING = "Open a chat tab to attach a recording.";

interface RecordingStep {
  state: RecordingState;
  effect: RecordingEffect;
}

const to = (phase: RecordingState["phase"], effect: RecordingEffect = null): RecordingStep => ({
  state: { phase },
  effect,
});

export function recordingTransition(state: RecordingState, event: RecordingEvent): RecordingStep {
  if (event.type === "aborted") return to("idle");
  if (event.type === "toggle") {
    if (state.phase === "selecting" || state.phase === "stopped") return to(state.phase);
    if (state.phase === "recording") return to("stopped", { type: "stop" });
    if (!event.tabId) return to("idle", { type: "notice", message: NO_CHAT_FOR_RECORDING });
    return to("selecting", { type: "select", tabId: event.tabId });
  }
  const { update } = event;
  switch (update.phase) {
    case "recording":
      return to("recording");
    case "stopping":
      return to("stopped");
    case "cancelled":
      return to("cancelled");
    case "failed":
      return to("idle", { type: "notice", message: update.message ?? t("Screen recording failed.") });
    case "finished":
      // Attach from any state: a reloaded window still receives the clip it never saw start.
      return update.path
        ? to("attached", { type: "attach", tabId: update.tabId, path: update.path })
        : to("idle", { type: "notice", message: t("Screen recording produced no file.") });
  }
}
