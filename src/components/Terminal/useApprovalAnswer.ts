import { useEffect, useRef, useState } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { isPromptClosed } from "../../lib/promptAnswers";
import type { PendingPrompt } from "../../lib/types";
import { cardDigit } from "./cardDigitKey";
import { approvalHotkey, createApprovalLatch } from "./composerModels";

export function useApprovalAnswer(prompt: PendingPrompt, tabId: string, active: boolean, allShown: boolean, onRespond: (value: string) => Promise<unknown>) {
  const pending = useRef(createApprovalLatch());
  const [busy, setBusy] = useState(false);
  const answer = async (value: string) => {
    if (!pending.current.claim()) return;
    setBusy(true);
    try { await onRespond(value); } catch (error) {
      if (isPromptClosed(error)) return;
      // The host binds the answer to this request, so trying again cannot answer twice.
      pending.current = createApprovalLatch();
      setBusy(false);
    }
  };
  const answerLatest = useLatestCallback(answer, []);
  useEffect(() => {
    if (!active) return;
    const handle = (event: KeyboardEvent) => {
      const value = approvalHotkey(prompt, cardDigit(event, tabId), allShown);
      if (value === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      void answerLatest(value);
    };
    document.addEventListener("keydown", handle, true);
    return () => document.removeEventListener("keydown", handle, true);
  }, [active, allShown, answerLatest, prompt, tabId]);
  return { answer, busy };
}
