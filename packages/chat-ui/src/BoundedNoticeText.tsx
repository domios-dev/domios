import { useState, type CSSProperties } from "react";
import { Check, Copy } from "lucide-react";
import { t } from "@codeterm/chat-core";
import { boundedNotice } from "./boundedNotice";
import { writeClipboardFlavours } from "./capsuleClipboard";

interface Props {
  text: string;
  className?: string;
  summaryClassName?: string;
  summaryStyle?: CSSProperties;
}

/** A status or error line kept to plain words; full raw details stay behind Copy details. */
export function BoundedNoticeText({ text, className = "", summaryClassName, summaryStyle }: Props) {
  const notice = boundedNotice(text);
  const [copied, setCopied] = useState(false);
  return (
    <div className={`flex min-w-0 items-start justify-between gap-2 ${className}`}>
      <span className={`min-w-0 flex-1 break-words ${summaryClassName ?? ""}`} style={summaryStyle}>{notice.summary}</span>
      {notice.details && (
        <button
          type="button"
          aria-label="Copy details"
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] opacity-80 hover:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
          style={{ color: copied ? "var(--ct-green)" : "var(--ct-muted-fg)" }}
          onClick={() => { void writeClipboardFlavours({ plain: notice.details!, portable: notice.details! }).then((ok) => { if (ok) setCopied(true); }); }}
          onMouseLeave={() => setCopied(false)}
          onBlur={() => setCopied(false)}
        >
          {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
          <span>{copied ? t("Copied") : t("Copy details")}</span>
        </button>
      )}
    </div>
  );
}
