import type { ReactNode } from "react";

/** A centered label between two hairlines. `children` replaces the visible label when it needs markup; `label` stays its name. */
export function ChatDaySeparator({ label, children }: { label?: string; children?: ReactNode }) {
  if (!label) return null;
  return <div role="separator" aria-label={label} className="mx-auto mb-3 flex items-center gap-3 text-[11px]" style={{ color: "var(--ct-muted-fg)", maxWidth: "var(--ct-chat-readable-width, 48rem)" }}>
    <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
    <span>{children ?? label}</span>
    <span className="h-px flex-1" style={{ background: "var(--ct-border)" }} />
  </div>;
}
