import { useCallback, useLayoutEffect, useRef } from "react";
import { useChatRowUiScope } from "./chatRowUiState";
import { DOCUMENT_PREVIEW_CAP, PHONE_DOCUMENT_PREVIEW_CAP, HTML_PREVIEW_CAP,
  htmlPreviewMeasurements, previewFrameReservations, previewOverflows } from "./previewFrameModel";

export function usePreviewFrame({ identity, complete, html = false, sourceKey, contentKey = identity, expanded }: {
  identity: string;
  complete: boolean;
  html?: boolean;
  sourceKey?: string;
  contentKey?: string;
  expanded: boolean;
}) {
  const row = useChatRowUiScope();
  const frameRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const first = useRef({ identity, complete });
  if (first.current.identity !== identity) first.current = { identity, complete };
  const current = useRef({ expanded, sourceKey });
  current.current = { expanded, sourceKey };
  const geometry = useRef<{ key: string; width: number; header: number } | null>(null);
  const htmlHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    htmlHeight.current = null;
    if (html && frameRef.current) frameRef.current.dataset.previewOverflow = "false";
  }, [contentKey, html]);
  const measuredHeight = useCallback((height: number) => {
    if (current.current.expanded) return;
    const source = current.current.sourceKey;
    htmlHeight.current = height;
    if (frameRef.current && bodyRef.current) {
      const overflowing = String(previewOverflows(height, bodyRef.current.clientHeight));
      if (frameRef.current.dataset.previewOverflow !== overflowing) frameRef.current.dataset.previewOverflow = overflowing;
    }
    const frame = frameRef.current;
    if (source && geometry.current && frame) {
      const width = Math.ceil(frame.getBoundingClientRect().width || frame.clientWidth || window.innerWidth);
      if (width !== geometry.current.width) return;
      htmlPreviewMeasurements.remember(`${source}\0${geometry.current.key}`, height + geometry.current.header + 2);
    }
  }, []);

  useLayoutEffect(() => {
    const frame = frameRef.current, body = bodyRef.current, content = contentRef.current;
    if (!frame || !body || !content || expanded) return;
    let width = -1;
    let phoneMode = false;
    const updateOverflow = () => {
      if (current.current.expanded) return;
      const overflowing = String(previewOverflows(html ? htmlHeight.current ?? body.scrollHeight : body.scrollHeight, body.clientHeight, body.scrollTop));
      if (frame.dataset.previewOverflow !== overflowing) frame.dataset.previewOverflow = overflowing;
    };
    const choose = () => {
      if (current.current.expanded) return;
      const nextWidth = Math.ceil(frame.getBoundingClientRect().width || frame.clientWidth || window.innerWidth);
      const phone = window.matchMedia("(max-width: 480px)").matches;
      if (width === nextWidth && phoneMode === phone) { updateOverflow(); return; }
      width = nextWidth;
      phoneMode = phone;
      const cap = html ? HTML_PREVIEW_CAP : phone ? PHONE_DOCUMENT_PREVIEW_CAP : DOCUMENT_PREVIEW_CAP;
      const font = window.getComputedStyle(content).font;
      const mono = window.getComputedStyle(frame).getPropertyValue("--ct-font-mono");
      const headerNode = frame.querySelector<HTMLElement>("[data-preview-header]");
      const header = headerNode ? headerNode.getBoundingClientRect().height || (phone ? 44 : 32) : 0;
      const mode = `${width}\0${phone}\0${font}\0${mono}\0${document.documentElement.lang}\0${header}`;
      geometry.current = { key: mode, width, header };
      const source = current.current.sourceKey;
      const readyFont = !document.fonts || document.fonts.status !== "loading";
      const deferredMedia = content.querySelector('img:not([data-chat-img-fixed]),iframe,canvas,video,audio,[data-code-language="mermaid"]');
      const natural = content.getBoundingClientRect().height || content.scrollHeight;
      const padding = window.getComputedStyle(body);
      const needed = html ? source ? htmlPreviewMeasurements.read(`${source}\0${mode}`) : undefined
        : first.current.complete && readyFont && !deferredMedia && (natural > 0 || content.clientWidth > 0)
          ? natural + header + (parseFloat(padding.paddingTop) || 0) + (parseFloat(padding.paddingBottom) || 0) + 2 : undefined;
      const height = previewFrameReservations.reserve(`${row ?? ""}\0${identity}\0${mode}`, cap, needed);
      frame.style.height = `${height}px`;
      updateOverflow();
    };
    choose();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === frame)) choose();
      else updateOverflow();
    });
    observer?.observe(frame);
    observer?.observe(body);
    observer?.observe(content);
    body.addEventListener("scroll", updateOverflow, { passive: true });
    window.addEventListener("resize", choose);
    return () => {
      observer?.disconnect();
      body.removeEventListener("scroll", updateOverflow);
      window.removeEventListener("resize", choose);
    };
  }, [identity, row, html, expanded]);

  return { frameRef, bodyRef, contentRef, measuredHeight };
}
