import type { RefObject } from "react";
import { frontendSignals } from "../../lib/frontendUpdate/appState";
import { readComposerDraft } from "../../lib/frontendUpdate/drafts";

/**
 * Runs a command the host carries out itself. The draft stays until the host accepted it;
 * `clear` is called only while the composer still holds that same draft.
 */
export async function runComposerCommand({ tabId, text, running, textareaRef, run, accepted, clear, fail, refocus }: {
  tabId: string;
  text: string;
  running: Set<string>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  run: () => Promise<unknown>;
  accepted: () => void;
  clear: () => void;
  fail: (message: string) => void;
  refocus: () => void;
}): Promise<void> {
  if (running.has(text)) return;
  const stored = () => readComposerDraft(frontendSignals.checkpointView().drafts, `tab-session-chat:${tabId}`);
  const typed = textareaRef.current?.value, saved = stored();
  running.add(text);
  try { await run(); }
  catch (error) { fail(error instanceof Error ? error.message : String(error)); return; }
  finally { running.delete(text); refocus(); }
  accepted();
  // The chat may have been closed meanwhile; then only its saved draft is left to compare.
  if (textareaRef.current ? textareaRef.current.value === typed : stored() === saved) clear();
}
