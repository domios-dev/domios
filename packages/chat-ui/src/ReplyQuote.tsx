import { Quote, X } from "lucide-react";
import { firstQuoteLine, isStructuredQuoteText, t, tp, type QuotePreview } from "@codeterm/chat-core";
import { useChatBlockHost } from "./blocks/ChatBlockHost";

export function QuoteContent({ label, excerpt }: { label: string; excerpt: string }) {
  return <>
    <Quote size={12} aria-hidden className="ct-reply-quote__mark" />
    <span className="ct-reply-quote__text">
      <span className="ct-reply-quote__label">{label}</span>
      {excerpt && <span className="ct-reply-quote__excerpt">{excerpt}</span>}
    </span>
  </>;
}

/** A reply's quoted message: a neutral bar, the quote mark, who and when, and one line of what was said. */
export function ReplyQuote({ label, excerpt, reference, preview, onOpen, onRemove }: {
  label: string;
  excerpt: string;
  reference?: string;
  preview?: QuotePreview;
  /** Sent form: the block is a button that shows the quoted message. */
  onOpen?: () => void;
  /** Draft form: the block carries a remove control. */
  onRemove?: () => void;
}) {
  const host = useChatBlockHost();
  const count = Number(/^(\d+) messages$/.exec(label)?.[1] ?? 0);
  const multiple = Number.isSafeInteger(count) && count > 1;
  const display = preview ?? (multiple ? undefined : reference ? host.quotePreview?.(reference) : undefined);
  const storedName = label.split(" · ", 1)[0].trim();
  const technical = /^(?:agent_activity|commandExecution|command_execution|mcp__\S+|(?:functions|tools|multi_tool_use)\.[\w.]+)$/.test(storedName) || isStructuredQuoteText(label);
  const shownLabel = multiple ? tp("{count} message", "{count} messages", count)
    : display ? display.translateLabel ? t(display.label) : display.label : technical ? t("Quote") : label;
  const storedExcerpt = firstQuoteLine(excerpt);
  const shownExcerpt = display?.excerpt ?? (technical && storedExcerpt.startsWith(storedName) ? storedExcerpt.slice(storedName.length).replace(/^:\s*/, "") : storedExcerpt);
  const body = <QuoteContent label={shownLabel} excerpt={firstQuoteLine(shownExcerpt)} />;
  return (
    <div
      className="ct-reply-quote"
      data-testid="reply-quote"
      data-variant={onRemove ? "draft" : "sent"}
      role="group"
      aria-label={onRemove ? t("Replying to {label}", { label: shownLabel }) : t("In reply to {label}", { label: shownLabel })}
    >
      {onOpen ? (
        <button type="button" className="ct-reply-quote__body" title="Show the quoted message" onClick={onOpen}>
          {body}
        </button>
      ) : (
        <div className="ct-reply-quote__body">{body}</div>
      )}
      {onRemove && (
        <button type="button" className="ct-reply-quote__remove" aria-label="Remove quote" title="Remove quote (Esc)" onClick={onRemove}>
          <X size={13} aria-hidden />
        </button>
      )}
    </div>
  );
}
