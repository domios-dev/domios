import { useRef } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { invoke } from "../../lib/bridge";
import { promptResponseArgs } from "../../lib/promptAnswers";
import type { NotificationPromptIdentity, PendingPrompt } from "../../lib/types";

export interface AskedPrompt {
  prompt: PendingPrompt | null;
  kind: NotificationPromptIdentity["kind"];
}

/** Sends the answer to the prompt it was given on; an answer that was not sent always rejects. */
export function usePromptResponder<T extends AskedPrompt>({ tabId, readOnly, onSending, onAnswered, onFailed }: {
  tabId: string;
  readOnly: boolean;
  onSending: (asked: T) => void;
  onAnswered: (asked: T) => void;
  onFailed: (error: unknown, typed: boolean) => void;
}) {
  const inFlight = useRef(new Set<string>());
  return useLatestCallback(async (asked: T, value: string, options?: { typed?: boolean }) => {
    const key = asked.prompt?.request_id ?? asked.prompt?.question ?? "";
    const unsent = readOnly ? "This chat is closed, so nothing was sent. Resume it to answer."
      : inFlight.current.has(key) ? "Your first answer is still being sent." : null;
    try {
      if (unsent) throw new Error(unsent);
      inFlight.current.add(key);
      onSending(asked);
      await invoke("mux_respond_prompt", promptResponseArgs(tabId, value, asked.prompt, asked.kind));
      onAnswered(asked);
    } catch (error) {
      onFailed(error, options?.typed === true);
      throw error;
    } finally {
      if (!unsent) inFlight.current.delete(key);
    }
  }, [tabId]);
}
