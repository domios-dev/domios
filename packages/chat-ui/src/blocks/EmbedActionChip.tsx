import React, { useState } from "react";
import { ChevronDown, ChevronRight, Sparkles } from "lucide-react";
import { t, type ParsedEmbedActionMeta } from "@codeterm/chat-core";

/**
 * Compact, collapsed-by-default chip shown in owner bubbles beneath the human label
 * when a tracked message originated from an interactive `<ds-app>` embed action.
 * Never renders raw JSON inline until explicitly expanded.
 */
export const EmbedActionChip = React.memo(function EmbedActionChip({ meta }: { meta: ParsedEmbedActionMeta }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="embed-action-chip" className="mt-1.5 text-[11px]">
      <button
        type="button"
        data-testid="embed-action-chip-toggle"
        aria-expanded={open}
        aria-label={t("Embed action from {app} ({view}: {action})", { app: meta.app, view: meta.view, action: meta.action })}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center gap-1 rounded-full border border-[var(--ct-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)]"
        style={{ background: "color-mix(in srgb, var(--ct-surface) 75%, transparent)" }}
      >
        <Sparkles size={11} aria-hidden="true" />
        <span>{t("Embed action · {app}", { app: meta.app })}</span>
        {open ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
      </button>
      {open && (
        <div
          data-testid="embed-action-chip-details"
          className="mt-1 rounded border border-[var(--ct-border)] p-2 font-mono text-[11px] text-[var(--ct-muted-fg)]"
          style={{ background: "var(--ct-bg)" }}
        >
          <div>
            {t("app: {app} · view: {view} · action: {action}", { app: meta.app, view: meta.view, action: meta.action })}
          </div>
          {meta.payloadJson && (
            <pre className="m-0 mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words text-[10px]">
              {meta.payloadJson}
            </pre>
          )}
        </div>
      )}
    </div>
  );
});
