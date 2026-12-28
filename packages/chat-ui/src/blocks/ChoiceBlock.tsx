import { useContext, useEffect, useRef, useState } from "react";
import { MessageMarkerErrorContext } from "../MessageMarker";
import { ChatCardMenu } from "../ChatCardMenu";
import { msg, t } from "@codeterm/chat-core";
import { Box, Check, Clapperboard, CodeXml, MessageCircle, MessageCircleQuestionMark } from "lucide-react";
import { ChatBlockFrame, type ChatBlockStatus } from "./ChatBlockFrame";
import { useChatBlockHost, useChatBlockMessageId, observeBlockInteraction } from "./ChatBlockHost";
import { useChoiceBinding } from "./choiceBinding";
import { choiceOutcome, type ChoiceOutcome } from "./choiceBlockModel";

const FIRST_RUN_ICONS = [Box, CodeXml, Clapperboard, MessageCircle];

const STATUS: Record<ChoiceOutcome["kind"], ChatBlockStatus> = {
  open: { label: msg("Waiting for you"), tone: "warn" },
  sending: { label: msg("Sending"), tone: "accent" },
  uncertain: { label: msg("Delivery unconfirmed; may have reached the agent"), tone: "warn" },
  chosen: { label: msg("Sent"), tone: "ok" },
  answered: { label: msg("Answered in chat"), tone: "muted" },
  unavailable: { label: msg("Answer in the agent's chat"), tone: "muted" },
};

function summaryFor(outcome: ChoiceOutcome): string {
  switch (outcome.kind) {
    case "open": return t("Tap an answer to send it as your reply.");
    case "sending": return t("Sending “{label}”…", { label: outcome.label });
    case "uncertain": return t("Delivery unconfirmed; may have reached the agent");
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
  const state = useChoiceBinding(bound?.binding, messageId ?? "");
  const [sending, setSending] = useState<string | null>(null);
  const [localError, setError] = useState<string | null>(null);
  const error = state?.delivery ? state.error ?? null : localError;
  const reportError = useContext(MessageMarkerErrorContext);
  const claimed = useRef(false);
  const outcome = choiceOutcome(options, bound ? state : null, sending);
  const open = outcome.kind === "open";
  const summary = state?.notice ?? summaryFor(outcome);
  useEffect(() => {
    if (!state?.delivery) return;
    setError(null); setSending(null); reportError?.(null);
  }, [state, reportError]);

  const choose = async (label: string) => {
    if (!bound || !messageId || claimed.current || !open) return;
    claimed.current = true;
    setError(null);
    reportError?.(null);
    setSending(label);
    try {
      if (!(await bound.choose(messageId, label))) {
        const reason = t("This question was already answered.");
        setError(reason);
        reportError?.(reason);
      }
      else observeBlockInteraction(blockHost, "choice", "submit");
    } catch (failure) {
      claimed.current = false;
      setSending(null);
      const current = bound.binding.read(messageId);
      const reason = current?.error ?? (current?.delivery ? null
        : t("Could not send “{label}”: {error}", { label, error: failure instanceof Error ? failure.message : String(failure) }));
      setError(reason);
      reportError?.(reason);
    } finally { claimed.current = false; }
  };

  const marker = { state: error ? "failed" as const : outcome.kind === "uncertain" ? "uncertain" as const : outcome.kind === "sending" ? "waiting" as const : open ? "question" as const : undefined, label: error ?? (open ? t("Needs your answer") : summary), content: error ?? summary };
  const picked = outcome.kind === "chosen" || outcome.kind === "sending" || outcome.kind === "uncertain" ? outcome.label : null;
  if (variant === "first-run" && (options.length === 2 || options.length === 4)) {
    const tiles = options.length === 4;
    return (
      <section data-chat-block="choice" aria-label="Choose a reply" className="ct-first-run-choice" style={{ position: "relative", boxShadow: error || open ? `inset 0 0 0 1px color-mix(in srgb, var(${error ? "--ct-red" : "--ct-accent"}) 55%, transparent)` : undefined }}>
        {!reportError && <span style={{ position: "absolute", right: 0, top: 0 }}><ChatCardMenu fallback label={t("Message actions")} marker={marker} items={[]} /></span>}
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
                <span aria-hidden="true" className={tiles ? "ct-first-run-choice-check" : undefined} style={{ width: 14, height: 14, flex: "none" }}>{isPicked && outcome.kind === "chosen" && <Check size={14} />}</span>
                <span>{label}</span>
              </button>
            );
          })}
        </div>
        <p role="status" aria-label={t(STATUS[outcome.kind].label)} className="sr-only" data-testid="chat-block-status">{summary}</p>
        {error && <p role="alert" className="sr-only">{error}</p>}
        {outcome.kind === "unavailable" && <p role="note" className="sr-only">{summaryFor(outcome)}</p>}
      </section>
    );
  }
  return (
    <ChatBlockFrame
      name="choice"
      attention={error ? "failed" : open ? "question" : undefined}
      marker={!reportError ? marker : undefined}
      source={source}
      title={t("Choose a reply")}
      askTitle="Choose a reply"
      icon={<MessageCircleQuestionMark size={14} aria-hidden="true" />}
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
                  <span aria-hidden="true" style={{ width: 12, height: 12, flex: "none" }}>{isPicked && outcome.kind === "chosen" && <Check size={12} style={{ color: "var(--ct-accent)" }} />}</span>
                  <span className="min-w-0 break-words">{label}</span>
                </button>
              );
            })}
          </div>
          {error && <p role="alert" className="sr-only">{error}</p>}
          <p role="status" aria-label={t(STATUS[outcome.kind].label)} className="sr-only" data-testid="chat-block-status">{t(STATUS[outcome.kind].label)}. {summary}</p>
        </>
      )}
      askText={`About this question (\`${source}\`): `}
    />
  );
}
