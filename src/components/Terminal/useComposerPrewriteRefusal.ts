import { useEffect, useRef } from "react";
import { authoredCause } from "../../lib/describeError";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { removeChatSend, subscribePrewriteAuthRefusal } from "./chatSendStore";
import { sameComposerReply, type ComposerReply } from "./composerReply";
import { accountAccessKind, formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal, type AccountAccessIssue, type AccountAccessKind } from "./prewriteAuthRefusal";

const MAX_TRACKED_SENDS = 8;

/** What a message carries besides its text. `attachments` includes the voice recordings. */
export interface DraftExtras { attachments: string[]; voice: string[]; reply: ComposerReply | null }
const NO_EXTRAS: DraftExtras = { attachments: [], voice: [], reply: null };

export interface TrackedDraftEntry {
  portable: string;
  editSeq: number;
  accountRecheckKey?: string;
  startedAt?: number;
  extras?: DraftExtras;
}

export function shouldRestoreRefusedDraft(
  entry: TrackedDraftEntry | undefined,
  currentInput: string,
  currentEditSeq: number,
): boolean {
  return Boolean(entry && currentInput.length === 0 && currentEditSeq === entry.editSeq);
}

export interface PrewriteDraftTrackerState {
  pending: Map<string, TrackedDraftEntry>;
  aliases: Map<string, string>;
  editSeq: number;
  input: string;
  pendingClear: boolean;
  submittedInput: string | null;
  restoringValue: string | null;
  latestSend?: string;
  pendingAccess?: { kind: AccountAccessKind; sendKey: string; startedAt: number };
}

export function createPrewriteDraftTracker(initialInput = ""): PrewriteDraftTrackerState {
  return {
    pending: new Map(),
    aliases: new Map(),
    editSeq: 0,
    input: initialInput,
    pendingClear: false,
    submittedInput: null,
    restoringValue: null,
  };
}

export function syncPrewriteDraftInput(state: PrewriteDraftTrackerState, input: string): void {
  if (state.pendingClear) {
    if (input.length === 0) {
      state.pendingClear = false;
      state.submittedInput = null;
      state.input = "";
    } else if (input !== state.submittedInput) {
      state.pendingClear = false;
      state.submittedInput = null;
      state.input = input;
      state.editSeq += 1;
    }
    return;
  }
  if (state.input !== input) {
    const isRestoredValue = state.restoringValue !== null && input === state.restoringValue;
    state.restoringValue = null;
    state.input = input;
    if (!isRestoredValue && input.length > 0) {
      state.editSeq += 1;
    }
  } else if (state.restoringValue !== null && input === state.restoringValue) {
    state.restoringValue = null;
  }
}

export function trackPrewriteSend(
  state: PrewriteDraftTrackerState,
  sendKey: string,
  portable: string,
  submittedInput: string,
  accountRecheckKey?: string,
  extras = NO_EXTRAS,
): void {
  // Record the pending submit clear immediately so fast refusals arriving before
  // React commits `setInput("")` still see an empty, unedited composer.
  state.pendingClear = true;
  state.submittedInput = submittedInput;
  state.input = "";
  state.restoringValue = null;
  state.pending.delete(sendKey);
  state.latestSend = sendKey;
  state.pendingAccess = undefined;
  state.pending.set(sendKey, { portable, editSeq: state.editSeq, accountRecheckKey, startedAt: performance.now(), extras });
  while (state.pending.size > MAX_TRACKED_SENDS) {
    const oldest = state.pending.keys().next().value;
    if (oldest == null) break;
    state.pending.delete(oldest);
    for (const [alias, target] of state.aliases) {
      if (target === oldest) state.aliases.delete(alias);
    }
  }
}

export function bindPrewriteSendId(
  state: PrewriteDraftTrackerState,
  sendKey: string,
  serverSendId: string,
): void {
  if (!serverSendId || serverSendId === sendKey || !state.pending.has(sendKey)) return;
  state.aliases.set(serverSendId, sendKey);
}

export function resolvePrewriteRefusalDraft(
  state: PrewriteDraftTrackerState,
  sendKey: string,
  serverSendId?: string,
): { resolvedKey: string; restorePortable: string | null; entry?: TrackedDraftEntry } {
  const canonicalKey = state.pending.has(sendKey)
    ? sendKey
    : serverSendId && state.pending.has(serverSendId)
      ? serverSendId
      : (serverSendId && state.aliases.get(serverSendId))
        ?? state.aliases.get(sendKey)
        ?? sendKey;
  const entry = state.pending.get(canonicalKey);
  if (!entry) {
    return { resolvedKey: canonicalKey, restorePortable: null };
  }
  state.pending.delete(canonicalKey);
  for (const [alias, target] of state.aliases) {
    if (target === canonicalKey) state.aliases.delete(alias);
  }
  if (!shouldRestoreRefusedDraft(entry, state.input, state.editSeq)) {
    return { resolvedKey: canonicalKey, restorePortable: null, entry };
  }
  state.pendingClear = false;
  state.submittedInput = null;
  return { resolvedKey: canonicalKey, restorePortable: entry.portable, entry };
}

export function markPrewriteDraftRestored(
  state: PrewriteDraftTrackerState,
  restoredInput: string,
): void {
  state.pendingClear = false;
  state.submittedInput = null;
  state.input = restoredInput;
  state.restoringValue = restoredInput;
}

/** Nothing newer is in the composer; what the sent message itself left there is no conflict. */
function onlyHolds(held: Omit<DraftExtras, "voice">, sent: DraftExtras): boolean {
  return held.attachments.every(path => sent.attachments.includes(path))
    && (!held.reply || sameComposerReply(held.reply, sent.reply));
}

interface UseComposerPrewriteRefusalOptions {
  tabId: string;
  input: string;
  restoreDraft: (portable: string, extras: DraftExtras) => string | void;
  /** The attachments and quote the composer holds now. */
  held: () => Omit<DraftExtras, "voice">;
  accountRecheckKey?: string;
  onRefusal: (message: string, access?: AccountAccessIssue) => void;
}

/**
 * Retains the submitted draft and surfaces real pre-write auth/scope denials beside
 * the composer on both preflight rejections and late zero-write status failures,
 * without clobbering newer edits. A message that cannot return to the composer keeps its bubble and Retry.
 */
export function useComposerPrewriteRefusal({
  tabId,
  input,
  restoreDraft,
  held,
  accountRecheckKey,
  onRefusal,
}: UseComposerPrewriteRefusalOptions) {
  const trackerRef = useRef<PrewriteDraftTrackerState | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = createPrewriteDraftTracker(input);
  }
  syncPrewriteDraftInput(trackerRef.current, input);

  useEffect(() => {
    const tracker = trackerRef.current!;
    tracker.pending.clear();
    tracker.aliases.clear();
    tracker.editSeq = 0;
    tracker.pendingClear = false;
    tracker.submittedInput = null;
    tracker.restoringValue = null;
    tracker.latestSend = undefined;
    tracker.pendingAccess = undefined;
  }, [tabId]);

  const heldRef = useRef(held);
  heldRef.current = held;

  const notifyRefusal = useLatestCallback(onRefusal, []);

  useEffect(() => {
    const tracker = trackerRef.current!;
    const pending = tracker.pendingAccess;
    if (!accountRecheckKey || !pending || pending.sendKey !== tracker.latestSend) return;
    tracker.pendingAccess = undefined;
    notifyRefusal("", { kind: pending.kind, key: accountRecheckKey, startedAt: pending.startedAt });
  }, [accountRecheckKey, notifyRefusal]);

  const applyRefusal = useLatestCallback((sendKey: string, reason: unknown, serverSendId?: string) => {
    const tracker = trackerRef.current!;
    const refusal = resolvePrewriteRefusalDraft(tracker, sendKey, serverSendId);
    const { resolvedKey } = refusal;
    const extras = refusal.entry?.extras ?? NO_EXTRAS;
    const restorePortable = onlyHolds(heldRef.current(), extras) ? refusal.restorePortable : null;
    if (restorePortable !== null) {
      const restored = restoreDraft(restorePortable, extras);
      markPrewriteDraftRestored(tracker, typeof restored === "string" ? restored : restorePortable);
      removeChatSend(tabId, resolvedKey);
      if (serverSendId && serverSendId !== resolvedKey) removeChatSend(tabId, serverSendId);
    }
    const kind = accountAccessKind(reason);
    const recheckKey = accountRecheckKey ?? refusal.entry?.accountRecheckKey;
    const startedAt = refusal.entry?.startedAt ?? performance.now();
    if (!kind || !recheckKey) {
      if (kind && resolvedKey === tracker.latestSend) {
        tracker.pendingAccess = { kind, sendKey: resolvedKey, startedAt };
      }
      notifyRefusal(authoredCause(formatPrewriteAuthRefusal(reason)));
    } else if (resolvedKey === tracker.latestSend) {
      tracker.pendingAccess = undefined;
      notifyRefusal("", { kind, key: recheckKey, startedAt });
    }
  }, []);

  useEffect(() => subscribePrewriteAuthRefusal(tabId, (status) => {
    applyRefusal(status.correlationId ?? status.send_id, status.error, status.send_id);
  }), [tabId, applyRefusal]);

  const trackSend = useLatestCallback((sendKey: string, portable: string, extras?: DraftExtras) => {
    trackPrewriteSend(trackerRef.current!, sendKey, portable, input, accountRecheckKey, extras);
  }, []);

  /** The text with every upload finished, so a refusal gives back files and not empty places. */
  const trackReady = useLatestCallback((sendKey: string, portable: string) => {
    const entry = trackerRef.current!.pending.get(sendKey);
    if (entry) entry.portable = portable;
  }, []);

  const bindSendId = useLatestCallback((sendKey: string, serverSendId: string) => {
    bindPrewriteSendId(trackerRef.current!, sendKey, serverSendId);
  }, []);

  const handleRequestError = useLatestCallback((sendKey: string, error: unknown): boolean => {
    if (!isProvenPrewriteAuthRefusal(error)) return false;
    applyRefusal(sendKey, error);
    return true;
  }, []);

  return { trackSend, trackReady, bindSendId, handleRequestError };
}
