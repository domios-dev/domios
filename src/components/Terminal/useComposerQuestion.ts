import { useRef, useState, type RefObject } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { hasCapsuleTokens } from "./composerCapsules";
import { isTypedAnswer, namesCommand, type OpenQuestion } from "./questionAnswerModel";

export { OpenQuestionContext } from "./openQuestionContext";

/** Routes plain typed text to the question open above this composer; everything else keeps the ordinary send. */
export function useComposerQuestion({ input, commands, textareaRef, restore, prepend, holdsMore, remember, resend }: {
  input: string;
  commands: readonly { name: string }[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  restore: (text: string) => string;
  prepend: (text: string) => void;
  /** Files or a quote wait in the composer; they belong to another message. */
  holdsMore: () => boolean;
  /** Puts accepted text into the recall history; a secret never gets there. */
  remember: (text: string) => void;
  /** The composer's ordinary send, with all its checks; the text stays in the composer when one refuses. */
  resend: (text: string) => void;
}) {
  const [question, setQuestion] = useState<OpenQuestion | null>(null);
  const closed = useRef<OpenQuestion | null>(null);
  const giveBack = useLatestCallback((text: string) => {
    if (textareaRef.current?.value) prepend(`${text}\n${input || textareaRef.current.value}`);
    else restore(text);
  }, []);
  const sendOrdinary = useLatestCallback((text: string) => {
    if (textareaRef.current?.value || holdsMore()) { giveBack(text); return; }
    resend(restore(text));
  }, []);
  /** "taken" lets the caller clear the composer, "stays" leaves the draft there, "message" is an ordinary send. */
  const take = (text: string, attachments: number, quoted: boolean, command: boolean): "taken" | "stays" | "message" => {
    if (!question || question === closed.current) return "message";
    const plainText = isTypedAnswer({ text, attachments, quoted, command: command || namesCommand(text, commands), hasCapsules: hasCapsuleTokens(text) });
    if (question.keepsBack(plainText)) return "stays";
    if (!plainText) return "message";
    void question.answerText(text).then((outcome) => {
      if (outcome === "refused") { giveBack(text); return; }
      if (outcome === "closed") {
        closed.current = question;
        sendOrdinary(text);
      } else if (outcome !== "hidden") remember(text);
    }, () => giveBack(text));
    return "taken";
  };
  return { placeholder: question?.placeholder, provide: setQuestion, take, submit: () => question?.submit(), passedBy: () => question?.passedBy() };
}
