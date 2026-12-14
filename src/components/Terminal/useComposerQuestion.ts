import { useState, type RefObject } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { hasCapsuleTokens } from "./composerCapsules";
import { submitUserText } from "./chatTurnTail";
import type { ChatSendStatus } from "./chatSendStatus";
import { isTypedAnswer, namesCommand, type OpenQuestion } from "./questionAnswerModel";

export { OpenQuestionContext } from "./openQuestionContext";

/** Routes plain typed text to the question open above this composer; everything else keeps the ordinary send. */
export function useComposerQuestion({ tabId, input, commands, textareaRef, restore, prepend, remember, onWillSendMessage, addOptimistic, observeChatSendStatus, showComposerError }: {
  tabId: string;
  input: string;
  commands: readonly { name: string }[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  restore: (text: string) => unknown;
  prepend: (text: string) => void;
  /** Puts accepted text into the recall history; a secret never gets there. */
  remember: (text: string) => void;
  onWillSendMessage: (text: string) => void;
  addOptimistic: (content: string) => string;
  observeChatSendStatus: (status: ChatSendStatus) => void;
  showComposerError: (message: string) => void;
}) {
  const [question, setQuestion] = useState<OpenQuestion | null>(null);
  const giveBack = useLatestCallback((text: string) => {
    if (textareaRef.current?.value) prepend(`${text}\n${input}`);
    else restore(text);
  }, []);
  const deliver = useLatestCallback((text: string) => {
    submitUserText(tabId, text, () => onWillSendMessage(text), addOptimistic, observeChatSendStatus, showComposerError);
  }, []);
  /** True when the open question took the text; the caller clears the composer. */
  const take = (text: string, attachments: number, quoted: boolean, command: boolean): boolean => {
    if (!question) return false;
    if (!isTypedAnswer({ text, attachments, quoted, command: command || namesCommand(text, commands), hasCapsules: hasCapsuleTokens(text) })) return false;
    void question.answerText(text).then((outcome) => {
      if (outcome === "refused") { giveBack(text); return; }
      if (outcome === "closed") deliver(text);
      if (outcome !== "hidden") remember(text);
    }, () => giveBack(text));
    return true;
  };
  return { placeholder: question?.placeholder, provide: setQuestion, take, submit: () => question?.submit(), passedBy: () => question?.passedBy() };
}
