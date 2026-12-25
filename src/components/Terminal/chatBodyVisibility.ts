import { msg } from "../../i18n";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { ChatAttachmentState, ChatUnavailableReason } from "./chatSessionAuthority";
import { QUEUED_IN_TURN, deliveryState, isWaitingForRemotePeer, waitsOnHost, type DeliverySend, type HostSendLedger } from "./chatDeliveryModel";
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
  hasPreSnapshotSends?: boolean;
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
const CHAT_BODY_LOADING: ChatBodyView = { kind: "starting", label: msg("Loading conversation") };

export function chatBodyView(input: ChatBodyInput): ChatBodyView {
  if (input.locked) return CHAT_BODY_LOCKED;
  if (input.restoreLoadRefused) return CHAT_BODY_NONE;
  if (input.bootView.kind === "launch_failed" || input.bootView.kind === "terminal_prompt" || input.bootView.kind === "exited") return input.bootView;
  if (input.attachmentError) return { kind: "attach_failed", reason: input.attachmentError };
  if (input.unavailable === "authority_mismatch") return { kind: "failed", reason: input.unavailable };
  if ((input.firstTurnReady || input.hasPreSnapshotSends) && !input.unavailable) return CHAT_BODY_NONE;
  if (input.hasHeldWindow) return CHAT_BODY_NONE;
  if (input.snapshotReady === false) {
    return input.unavailable ? { kind: "failed", reason: input.unavailable } : CHAT_BODY_LOADING;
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

type PreSnapshotDelivery = {
  hasBoundSession: boolean;
  attachmentState: ChatAttachmentState;
  attachmentPaused: boolean;
  unavailable?: ChatUnavailableReason | null;
  hostStatuses?: HostSendLedger;
  localFirstTurnSends: readonly DeliverySend[];
  undelivered: readonly DeliverySend[];
};

function initialAttachmentPending(state: ChatAttachmentState | undefined): boolean {
  return state === undefined || state === "idle" || state === "attaching";
}

function isActiveHostQueue(send: DeliverySend, ledger?: HostSendLedger): boolean {
  if (waitsOnHost(send, ledger)) return true;
  return send.status?.state === "written" && send.status.pending_reason === QUEUED_IN_TURN
    && (ledger === undefined || ledger.get(send.status.send_id)?.state === "written");
}

function waitsForTranscript(send: DeliverySend, ledger?: HostSendLedger): boolean {
  if (!send.restored) return false;
  return !isActiveHostQueue(send, ledger) && !isWaitingForRemotePeer(send);
}

export function preSnapshotDeliverySends(facts: PreSnapshotDelivery): readonly DeliverySend[] {
  const firstTurn = facts.localFirstTurnSends.filter(send => !send.restored && deliveryState(send) === "delivered");
  const sends = firstTurn.length ? [...facts.undelivered, ...firstTurn] : facts.undelivered;
  const loadFailed = facts.attachmentState === "failed" || facts.unavailable != null;
  const waitingForHistory = !facts.attachmentPaused && (
    loadFailed || (facts.hasBoundSession && initialAttachmentPending(facts.attachmentState))
  );

  // Runtime and setup notices can coexist with an in-flight history read.
  return waitingForHistory && sends.some(send => waitsForTranscript(send, facts.hostStatuses))
    ? sends.filter(send => !waitsForTranscript(send, facts.hostStatuses))
    : sends;
}

export function chatRowVisible(
  msg: NormalizedChatMessage,
  facts: {
    setupView: ChatBodyView;
    snapshotReady: boolean;
    hasHeldWindow: boolean;
    attachmentState?: ChatAttachmentState;
    showRemoteState?: boolean;
    preSnapshotSends: readonly DeliverySend[];
  },
): boolean {
  if (isOpenInteractiveRow(msg)) return true;
  if (facts.setupView.kind !== "none") {
    if ((facts.setupView.kind === "attach_failed" || facts.setupView.kind === "failed")
      && (facts.snapshotReady || facts.hasHeldWindow)) {
      return true;
    }
    return isLocalSendRow(msg, facts.preSnapshotSends);
  }
  if (facts.snapshotReady || facts.hasHeldWindow || isLocalSendRow(msg, facts.preSnapshotSends)) return true;
  return (facts.showRemoteState || !initialAttachmentPending(facts.attachmentState))
    && (msg.type === "system" || msg.type === "status");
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
