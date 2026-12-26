import { useRef, useState } from "react";
import { msg, t } from "@codeterm/chat-core";
import { Box, Check, Clapperboard, CodeXml, MessageCircle, MessageCircleQuestionMark } from "lucide-react";
import { MotionSpinner } from "../motion/MotionSpinner";
import { ChatBlockFrame, type ChatBlockStatus } from "./ChatBlockFrame";
import { useChatBlockHost, useChatBlockMessageId, observeBlockInteraction } from "./ChatBlockHost";
import { useLiveBinding } from "./liveBinding";
import { choiceOutcome, type ChoiceOutcome } from "./choiceBlockModel";

const FIRST_RUN_ICONS = [Box, CodeXml, Clapperboard, MessageCircle];

const STATUS: Record<ChoiceOutcome["kind"], ChatBlockStatus> = {
  open: { label: msg("Waiting for you"), tone: "warn" },
  sending: { label: msg("Sending"), tone: "accent" },
  chosen: { label: msg("Sent"), tone: "ok" },
  answered: { label: msg("Answered in chat"), tone: "muted" },
  unavailable: { label: msg("Answer in the agent's chat"), tone: "muted" },
};

function summaryFor(outcome: ChoiceOutcome): string {
  switch (outcome.kind) {
    case "open": return t("Tap an answer to send it as your reply.");
    case "sending": return t("Sending “{label}”…", { label: outcome.label });
    case "chosen": return t("You replied “{label}”.", { label: outcome.label });
    case "answered": return t("You replied in the chat instead.");
    case "unavailable": return t("These answers can be sent only from the chat they were asked in.");
  }
}

export function ChoiceBlock({ options, source, variant }: { options: string[]; source: string; variant?: "first-run" }) {
  const blockHost = useChatBlockHost();
  const host = blockHost.choice;
  const messageId = useChatBlockMessageId();
  const bound = host && messageId ? host : undefined;
  const state = useLiveBinding(bound?.binding, messageId ?? "", null);
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const claimed = useRef(false);
  const outcome = choiceOutcome(options, bound ? state : null, sending);
  const open = outcome.kind === "open";

  const choose = async (label: string) => {
    if (!bound || !messageId || claimed.current || !open) return;
    claimed.current = true;
    setError(null);
    setSending(label);
    try {
      if (!(await bound.choose(messageId, label))) setError(t("This question was already answered."));
      else observeBlockInteraction(blockHost, "choice", "submit");
    } catch (failure) {
      claimed.current = false;
      setSending(null);
      setError(t("Could not send “{label}”: {error}", { label, error: failure instanceof Error ? failure.message : String(failure) }));
    }
  };

  const picked = outcome.kind === "chosen" || outcome.kind === "sending" ? outcome.label : null;
  if (variant === "first-run" && (options.length === 2 || options.length === 4)) {
    const tiles = options.length === 4;
    return (
      <section data-chat-block="choice" aria-label="Choose a reply" className="ct-first-run-choice">
        <div role="group" aria-label="Answers" className={tiles ? "ct-first-run-choice-grid" : "ct-first-run-choice-actions"}>
          {options.map((label, index) => {
            const Icon = FIRST_RUN_ICONS[index];
            const isPicked = label === picked;
            return (
              <button
                key={label}
                type="button"
                data-choice-option={label}
                aria-pressed={isPicked}
                disabled={!open}
                onClick={() => void choose(label)}
                className={tiles ? "ct-first-run-choice-tile" : "ct-first-run-choice-action"}
                data-picked={isPicked || undefined}
              >
                {tiles && <Icon size={20} aria-hidden="true" />}
                {isPicked && <Check size={14} aria-hidden="true" className={tiles ? "ct-first-run-choice-check" : undefined} />}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
        <p role="status" className="sr-only" data-testid="chat-block-status">{summaryFor(outcome)}</p>
        {error && <p role="alert" className="m-0 mt-2 text-xs" style={{ color: "var(--ct-err)" }}>{error}</p>}
        {outcome.kind === "unavailable" && <p role="note" className="ct-first-run-choice-unavailable">{summaryFor(outcome)}</p>}
      </section>
    );
  }
  return (
    <ChatBlockFrame
      name="choice"
      source={source}
      title={t("Choose a reply")}
      askTitle="Choose a reply"
      icon={<MessageCircleQuestionMark size={14} aria-hidden="true" />}
      status={{ ...STATUS[outcome.kind], label: t(STATUS[outcome.kind].label) }}
      summary={summaryFor(outcome)}
      pinnable={false}
      muted={outcome.kind === "answered" || outcome.kind === "unavailable"}
      body={(
        <>
          <div role="group" aria-label="Answers" className="flex min-w-0 flex-wrap gap-1.5">
            {options.map((label) => {
              const isPicked = label === picked;
              return (
                <button
                  key={label}
                  type="button"
                  data-choice-option={label}
                  aria-pressed={isPicked}
                  disabled={!open}
                  onClick={() => void choose(label)}
                  className={`ct-bar-pill max-w-full text-left disabled:cursor-default${isPicked ? " ct-bar-pill--primary" : ""} ${!open && !isPicked ? "opacity-45" : ""}`}
                  style={{ height: "auto", minHeight: 28, paddingBlock: 4, whiteSpace: "normal" }}
                >
                  {isPicked && (outcome.kind === "sending"
                    ? <MotionSpinner size={12} />
                    : <Check size={12} aria-hidden="true" className="shrink-0" style={{ color: "var(--ct-accent)" }} />)}
                  <span className="min-w-0 break-words">{label}</span>
                </button>
              );
            })}
          </div>
          {error && <p role="alert" className="m-0 mt-2 text-xs" style={{ color: "var(--ct-err)" }}>{error}</p>}
        </>
      )}
      askText={`About this question (\`${source}\`): `}
    />
  );
}
