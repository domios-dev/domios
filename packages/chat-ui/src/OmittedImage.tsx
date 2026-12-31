import { Image as ImageIcon } from "lucide-react";
import { t } from "@codeterm/chat-core";

/** A stable file-shaped receipt for image bytes the host did not send. It has no image actions. */
export function OmittedImage({ bytes }: { bytes: number }) {
  const label = t("Image is too large to show here");
  const size = t("{fixed} MB", { fixed: (bytes / (1024 * 1024)).toFixed(1) });
  return <span data-testid="chat-omitted-image" title={`${label} · ${size}`}
    className="inline-flex h-14 max-w-full items-center gap-2 rounded-md border px-3 align-middle text-xs"
    style={{ height: 56, minWidth: 0, boxSizing: "border-box", color: "var(--ct-muted-fg)", borderColor: "var(--ct-border)", background: "var(--ct-surface)" }}>
    <ImageIcon size={16} aria-hidden className="shrink-0" />
    <span className="min-w-0 truncate">{label}</span>
    <span className="shrink-0 tabular-nums">{size}</span>
  </span>;
}
