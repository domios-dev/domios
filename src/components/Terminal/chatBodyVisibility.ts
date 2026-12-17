import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { ChatAttachmentState, ChatUnavailableReason } from "./chatSessionAuthority";
import type { DeliverySend } from "./chatDeliveryModel";
import { isLocalSendRow } from "./firstTurnLocalRows";
import { placeOutboundReports, type OutboundReportPlacement } from "./outboundReportPlacement";

/** What the chat body is allowed to draw. Exactly one authority, so the view
 *  shows the setup/loading state or the content, never both. */
export type ChatBodyView =
  | { kind: "none" }
  | { kind: "starting"; label: string }
  | { kind: "terminal_prompt" }
  | { kind: "exited" }
  | { kind: "launch_failed"; reason: string | null }
  | { kind: "attach_failed"; reason: string }
  | { kind: "locked" }
  | { kind: "failed"; reason: ChatUnavailableReason };

export interface ChatBodyInput {
  firstTurnReady?: boolean;
  snapshotReady?: boolean;
  hasHeldWindow?: boolean;
  hasUndeliveredSends?: boolean;
  hasTranscript: boolean;
  chatLoading: boolean;
  unavailable: ChatUnavailableReason | null;
  bootView: ChatBodyView;
  attachmentError?: string | null;
  locked?: boolean;
  restoreLoadRefused?: boolean;
}

export const CHAT_BODY_NONE: ChatBodyView = { kind: "none" };
const CHAT_BODY_LOCKED: ChatBodyView = { kind: "locked" };

export function chatBodyView(input: ChatBodyInput): ChatBodyView {
  if (input.locked) return CHAT_BODY_LOCKED;
  if (input.restoreLoadRefused) return CHAT_BODY_NONE;
  if (input.bootView.kind === "launch_failed" || input.bootView.kind === "terminal_prompt" || input.bootView.kind === "exited") return input.bootView;
  if (input.attachmentError) return { kind: "attach_failed", reason: input.attachmentError };
  if (input.unavailable === "authority_mismatch") return { kind: "failed", reason: input.unavailable };
  if ((input.firstTurnReady || input.hasUndeliveredSends) && !input.unavailable) return CHAT_BODY_NONE;
  if (input.hasHeldWindow) return CHAT_BODY_NONE;
  if (input.snapshotReady === false) {
    return input.unavailable ? { kind: "failed", reason: input.unavailable } : { kind: "starting", label: "Loading conversation" };
  }
  if (input.snapshotReady === true) return CHAT_BODY_NONE;
  if (input.hasTranscript) return CHAT_BODY_NONE;
  if (input.unavailable) return { kind: "failed", reason: input.unavailable };
  return input.bootView;
}

/** The rails are content: they render only once the body has no setup or
 *  loading state left to own, and always once it has none. */
export function chatRailsVisible(view: ChatBodyView): boolean {
  return view.kind === "none";
}

/** Only part of the transcript is drawn while a relaunch reattaches it: local send rows, without the rows they follow. */
export function chatRowsPartial(view: ChatBodyView, facts: { snapshotReady: boolean; hasHeldWindow: boolean; firstTurnReady: boolean }): boolean {
  return view.kind !== "none" || (!facts.snapshotReady && !facts.hasHeldWindow && !facts.firstTurnReady);
}

/** Open questions and approval rows wait on the person, so attach gating never hides them. */
export function isOpenInteractiveRow(msg: NormalizedChatMessage): boolean {
  if (msg.interactive && msg.interactive.length > 0) return true;
  if (msg.systemSubtype === "approval") return true;
  if (msg.systemSubtype === "action_denied") {
    const input = msg.toolInput as { approval?: unknown; approved?: unknown } | undefined;
    if (input?.approval && input.approved !== true) return true;
  }
  return false;
}

/** Rows allowed to paint in the log before a snapshot or held window lands:
 *  open interactive prompts always paint, current-attempt local sends paint
 *  immediately, and notices paint once initial attach settles (`awaiting_store`,
 *  `awaiting_session`, `failed`) — never stale prior-attempt sends. */
export function chatRowVisible(
  msg: NormalizedChatMessage,
  facts: {
    setupView: ChatBodyView;
    showRemoteState: boolean;
    snapshotReady: boolean;
    hasHeldWindow: boolean;
    firstTurnReady: boolean;
    attachmentState?: ChatAttachmentState;
    localFirstTurnSends: readonly DeliverySend[];
    undelivered: readonly DeliverySend[];
  },
): boolean {
  if (isOpenInteractiveRow(msg)) return true;
  if (facts.setupView.kind !== "none") {
    if ((facts.setupView.kind === "attach_failed" || facts.setupView.kind === "failed")
      && (facts.showRemoteState || facts.snapshotReady || facts.hasHeldWindow)) {
      return true;
    }
    return isLocalSendRow(msg, facts.undelivered);
  }
  if (facts.showRemoteState || facts.snapshotReady || facts.hasHeldWindow) return true;
  if (isLocalSendRow(msg, facts.firstTurnReady ? facts.localFirstTurnSends : facts.undelivered)) return true;
  const initialAttachPending = facts.attachmentState === undefined
    || facts.attachmentState === "idle"
    || facts.attachmentState === "attaching";
  return !initialAttachPending && (msg.type === "system" || msg.type === "status");
}

/** A setup state beside rows takes a row of the log, so it and they can never cover each other. */
export function setupFlowsInLog(view: ChatBodyView, restoreLoadRefused: boolean, hasRows: boolean): boolean {
  return restoreLoadRefused || view.kind === "attach_failed" || view.kind === "failed"
    || view.kind === "exited" || view.kind === "terminal_prompt"
    || (view.kind === "launch_failed" && hasRows);
}

export function chatChannelLoadingRow(loading: boolean, view: ChatBodyView, snapshotReady: boolean, hasHeldWindow = false): "model" | null {
  return loading && (!snapshotReady || hasHeldWindow) && view.kind === "none" ? "model" : null;
}

function emptyPlacement(): OutboundReportPlacement {
  return { afterIndex: new Map(), trailing: [] };
}

export interface ChatRailPlacements {
  reports: OutboundReportPlacement;
  asks: OutboundReportPlacement;
}

export function placeChatRails<M>(args: {
  visible: boolean;
  /** Transcript rows exist above the drawn window, hidden or not yet loaded. */
  hiddenBefore: boolean;
  /** Newer transcript rows exist below the drawn window. */
  hiddenAfter: boolean;
  messages: M[];
  messageTimeMs: (message: M) => number | null;
  reportTimes: Array<number | null>;
  reportPositions?: { sourceMessageIds: string[]; messageId: (message: M) => string; reportMessageIds: Array<string | null> };
  askTimes: Array<number | null>;
  askPositions?: { sourceMessageIds: string[]; messageId: (message: M) => string; reportMessageIds: Array<string | null> };
}): ChatRailPlacements {
  if (!args.visible) {
    return { reports: emptyPlacement(), asks: emptyPlacement() };
  }
  const bounds = { hiddenBefore: args.hiddenBefore, hiddenAfter: args.hiddenAfter };
  return {
    reports: placeOutboundReports(args.messages, args.messageTimeMs, args.reportTimes, args.reportPositions, bounds),
    asks: placeOutboundReports(args.messages, args.messageTimeMs, args.askTimes, args.askPositions, bounds),
  };
}

/** How many rows a rail actually renders — the row count the view emits. */
export function railRowCount(placement: OutboundReportPlacement): number {
  let rows = placement.trailing.length;
  for (const bucket of placement.afterIndex.values()) rows += bucket.length;
  return rows;
}

export function composerVisible(view: ChatBodyView): boolean {
  return view.kind !== "locked";
}
