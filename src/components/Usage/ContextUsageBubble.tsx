import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { ContextUsageDetail } from "./ContextUsageDetail";
import { contextMetricForGlyph, contextUsageLabel, type ContextUsage } from "./contextUsage";
import { UsageMetricGlyph } from "./UsageMetricGlyph";

/** A usage pill for a session showing its shared context projection. */
export function ContextUsageBubble({ title, usage, capturedAt, reason, onOpenHistory, children }: {
  title: string; usage: ContextUsage; capturedAt: number | null; reason?: string; onOpenHistory?: () => void; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (open) closeButton.current?.focus({ preventScroll: true });
  }, [open]);
  const state = usage.state;
  return (
    <div className="ct-usage" style={{ position: "relative", display: "inline-flex" }} data-testid="usage-context-bubble">
      <button ref={button} type="button"
        className={["ct-bar-pill ct-usage-bubble", state === "warn" ? "is-warn" : "", state === "danger" ? "is-danger" : "", usage.kind === "unknown" ? "is-quiet" : "", open ? "is-open" : ""].filter(Boolean).join(" ")}
        aria-label={contextUsageLabel(usage)} aria-haspopup="dialog" aria-expanded={open}
        onClick={(event) => { event.stopPropagation(); setOpen((value) => !value); }}>
        <UsageMetricGlyph metric={contextMetricForGlyph(usage)} state={state} separated={false} tooltip={!open} />
      </button>
      <AnchoredPopover open={open} anchor={button} placement="bottom-end" className="ct-usage" onClose={close}>
        <ContextUsageDetail title={title} usage={usage} now={Date.now()} capturedAt={capturedAt} reason={reason}
          closeButton={onOpenHistory ? undefined : closeButton} onClose={() => {
            close();
            button.current?.focus({ preventScroll: true });
          }}
          onOpenHistory={onOpenHistory ? () => { onOpenHistory(); setOpen(false); } : undefined} />
      </AnchoredPopover>
      {children}
    </div>
  );
}
