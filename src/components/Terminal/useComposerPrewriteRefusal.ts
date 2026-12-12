import { useEffect, useRef } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { removeChatSend, subscribePrewriteAuthRefusal } from "./chatSendStore";
import { formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";

const MAX_TRACKED_SENDS = 8;

export interface TrackedDraftEntry {
  portable: string;
  editSeq: number;
}

export function shouldRestoreRefusedDraft(
  entry: TrackedDraftEntry | undefined,
  currentInput: string,
  currentEditSeq: number,
): boolean {
  return Boolean(entry && currentInput.length === 0 && currentEditSeq === entry.editSeq);
}

interface UseComposerPrewriteRefusalOptions {
  tabId: string;
  input: string;
  restoreDraft: (portable: string) => void;
  onRefusal: (message: string) => void;
}

/**
 * Retains the submitted draft and surfaces real pre-write auth/scope denials beside
 * the composer on both preflight rejections and late zero-write status failures,
 * without clobbering newer edits or leaving a retryable bubble behind.
 */
export function useComposerPrewriteRefusal({
  tabId,
  input,
  restoreDraft,
  onRefusal,
}: UseComposerPrewriteRefusalOptions) {
  const pendingRef = useRef<Map<string, TrackedDraftEntry>>(new Map());
  const editSeqRef = useRef(0);
  const inputRef = useRef(input);
  const restoringRef = useRef(false);

  if (inputRef.current !== input) {
    inputRef.current = input;
    if (!restoringRef.current && input.length > 0) {
      editSeqRef.current += 1;
    }
    restoringRef.current = false;
  }

  useEffect(() => {
    pendingRef.current.clear();
    editSeqRef.current = 0;
  }, [tabId]);

  const applyRefusal = useLatestCallback((sendKey: string, reason: unknown) => {
    const entry = pendingRef.current.get(sendKey);
    if (entry) {
      pendingRef.current.delete(sendKey);
      if (shouldRestoreRefusedDraft(entry, inputRef.current, editSeqRef.current)) {
        restoringRef.current = true;
        restoreDraft(entry.portable);
      }
    }
    removeChatSend(tabId, sendKey);
    onRefusal(formatPrewriteAuthRefusal(reason));
  }, [tabId, restoreDraft, onRefusal]);

  useEffect(() => subscribePrewriteAuthRefusal(tabId, (status) => {
    const key = status.correlationId && pendingRef.current.has(status.correlationId)
      ? status.correlationId
      : pendingRef.current.has(status.send_id)
        ? status.send_id
        : status.correlationId ?? status.send_id;
    applyRefusal(key, status.error);
  }), [tabId, applyRefusal]);

  const trackSend = useLatestCallback((sendKey: string, portable: string) => {
    const map = pendingRef.current;
    map.delete(sendKey);
    map.set(sendKey, { portable, editSeq: editSeqRef.current });
    while (map.size > MAX_TRACKED_SENDS) {
      const oldest = map.keys().next().value;
      if (oldest == null) break;
      map.delete(oldest);
    }
  }, []);

  const handleRequestError = useLatestCallback((sendKey: string, error: unknown): boolean => {
    if (!isProvenPrewriteAuthRefusal(error)) return false;
    applyRefusal(sendKey, error);
    return true;
  }, [applyRefusal]);

  return { trackSend, handleRequestError };
}
