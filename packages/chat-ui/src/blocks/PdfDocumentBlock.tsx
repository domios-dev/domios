import { useEffect, useRef, useState } from "react";
import { FileText, Maximize2 } from "lucide-react";
import { attachmentPathName, getLocale, t } from "@codeterm/chat-core";
import { ChatCardMenu } from "../ChatCardMenu";
import { FullscreenOverlay, useFullscreenViewer } from "../FullscreenOverlay";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { MarkdownLink } from "../MarkdownLink";
import { buildMediaMenuItems } from "./mediaBlockShared";
import { usePdfPreview } from "./usePdfPreview";
import { DOCUMENT_PREVIEW_HEIGHT } from "../media/mediaSizeModel";
import "../previewFrames.css";

function fileSize(bytes: number): string {
  const [unit, divisor] = bytes >= 1e6 ? ["megabyte", 1e6] as const : bytes >= 1e3 ? ["kilobyte", 1e3] as const : ["byte", 1] as const;
  return new Intl.NumberFormat(getLocale(), {
    style: "unit", unit, unitDisplay: unit === "byte" ? "long" : "short", maximumFractionDigits: unit === "megabyte" ? 1 : 0,
  }).format(bytes / divisor);
}

export function PdfDocumentBlock({ path, bare = false, fullscreenRequest = 0, onOpen }: {
  path: string;
  bare?: boolean;
  fullscreenRequest?: number;
  onOpen?: () => void;
}) {
  const tabId = useLocalArtifactTabId();
  const preview = usePdfPreview(path, tabId);
  const [fullscreen, setFullscreen] = useState(false);
  const section = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const outerFullscreen = useFullscreenViewer();
  const name = attachmentPathName(path);
  const normalized = path.replaceAll("\\", "/");
  const encoded = normalized.split("/").map((part, index) => index === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join("/");
  const href = `file://${normalized.startsWith("/") ? "" : "/"}${encoded}`;
  const size = preview.info ? fileSize(preview.info.size) : "";
  const items = buildMediaMenuItems({ label: name, path, tabId });
  const requestShow = preview.show;
  useEffect(() => {
    if (fullscreenRequest) {
      setFullscreen(true);
      requestShow();
    }
  }, [fullscreenRequest, requestShow]);
  function expand() {
    setFullscreen(true);
    void preview.show();
    onOpen?.();
  }
  const header = <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm">
    <FileText size={16} aria-hidden className="shrink-0" />
    <span className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</span>
    <span className="w-[88px] shrink-0 truncate text-xs tabular-nums opacity-70" title={size}>{size ? t("PDF · {size}", { size }) : t("PDF")}</span>
    <MarkdownLink href={href} allowLocalFiles className="ct-media-btn">{t("Open")}</MarkdownLink>
    {!outerFullscreen && <button type="button" className="ct-media-icon-btn" onClick={expand} aria-label={t("Fullscreen {label}", { label: name })} title={t("Fullscreen")}><Maximize2 size={14} aria-hidden /></button>}
    <ChatCardMenu label={t("Actions for {label}", { label: name })} items={items} fallback />
  </div>;
  return <section ref={section} data-testid="chat-ds-document" className={`ct-preview-card${bare ? "" : " ct-doc-card my-2 overflow-hidden rounded-lg border"}`}
    style={bare ? undefined : { borderColor: "var(--ct-border)", background: "var(--ct-surface)" }} aria-label={t("PDF preview: {name}", { name })}>
    <FullscreenOverlay panelRef={panel} open={fullscreen} label={t("Fullscreen {label}", { label: name })} onClose={() => setFullscreen(false)} returnFocusRef={section} header={fullscreen ? header : undefined}>
      {!fullscreen && header}
      <div role="region" aria-label={name} tabIndex={0} className={fullscreen ? "flex min-h-0 flex-1 flex-col" : "ct-preview-viewport"} style={fullscreen ? undefined : { height: DOCUMENT_PREVIEW_HEIGHT }}>
      {preview.url ? <iframe src={preview.url} referrerPolicy="no-referrer" title={t("PDF preview: {name}", { name })} className="block h-full w-full min-h-0 flex-1 border-0" />
        : <div className="px-3 pb-3 text-sm">
          {preview.canShow && <button type="button" className="ct-media-btn" disabled={preview.loading} onClick={() => { void preview.show(); onOpen?.(); }}>{preview.loading ? t("Loading…") : t("Show")}</button>}
          {preview.info && !preview.viewerAvailable && <p className="opacity-70">{t("Open this PDF in another app to view it.")}</p>}
          {preview.info && preview.info.size > preview.info.limit && <p className="opacity-70">{t("This PDF is too large for inline preview. Open it in another app.")}</p>}
          {preview.error && <><p role="status" className="opacity-70">{preview.error}</p><button type="button" className="ct-media-btn" onClick={preview.retry}>{t("Try again")}</button></>}
        </div>}
      </div>
    </FullscreenOverlay>
  </section>;
}
