import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t, tp, type DsCanvas } from "@codeterm/chat-core";
import { readThemeVars } from "../HtmlPreviewBlock";
import { CanvasRegionsLayer } from "./CanvasRegionsLayer";
import { CanvasItemView } from "./canvasItems";
import { CanvasViewer } from "./CanvasViewer";
import { useVisibleIds } from "./useVisibleIds";
import { CANVAS_INLINE_HEIGHT, canvasViewTarget, chooseLiveFrames, fitPreview, isLiveFrameItem, layoutCanvas } from "./canvasBlockModel";

const DOTTED_GROUND = {
  backgroundColor: "var(--ct-bg)",
  backgroundImage: "radial-gradient(circle, color-mix(in srgb, var(--ct-fg) 10%, transparent) 0.85px, transparent 1.3px)",
  backgroundSize: "32px 32px",
};

function usePreviewWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || element.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

/** Static inline preview for a read-only chat `<ds-canvas>` that opens into `CanvasViewer`. */
export function CanvasPreview({ canvas, view, fullscreenRequest = 0, notice, onOpen }: {
  canvas: DsCanvas;
  view?: string;
  fullscreenRequest?: number;
  onOpen?: () => void;
  notice?: { text: string; reason?: string };
}) {
  const layout = useMemo(() => layoutCanvas(canvas), [canvas]);
  const theme = useMemo(() => readThemeVars(), []);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (fullscreenRequest) setOpen(true); }, [fullscreenRequest]);
  const { ref, width } = usePreviewWidth();
  const { observe, isVisible } = useVisibleIds();
  const observePreview = observe("preview");
  const previewRef = useCallback((element: HTMLDivElement | null) => { ref.current = element; observePreview(element); }, [ref, observePreview]);
  const viewBounds = canvasViewTarget(canvas, view)?.bounds;
  const fit = fitPreview(viewBounds ?? layout.bounds, width, CANVAS_INLINE_HEIGHT);
  const onScreen = !open && width > 0 && isVisible("preview");
  const live = chooseLiveFrames(layout.items.filter((placed) => isLiveFrameItem(placed.item)).map((placed) => ({ id: placed.item.id, visible: onScreen })), null);
  const items = (
    <>
      <CanvasRegionsLayer regions={layout.regions} />
      {layout.items.map((placed) => <CanvasItemView key={placed.item.id} placed={placed} live={live.has(placed.item.id)} interactive={false} theme={theme} />)}
    </>
  );
  const title = canvas.title || t("Canvas");
  const count = tp("{count} item", "{count} items", layout.items.length, { count: layout.items.length });
  return (
    <figure data-testid="chat-ds-canvas" className="my-2 min-w-0 max-w-full">
      <div ref={previewRef} role="button" tabIndex={0} aria-label={t("Open canvas {title}, {count}", { title, count })} aria-haspopup="dialog"
        className="relative w-full cursor-zoom-in overflow-hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
        style={{ height: CANVAS_INLINE_HEIGHT, border: "1px solid var(--ct-border)", borderRadius: 8, boxSizing: "border-box", ...DOTTED_GROUND }}
        onClick={(event) => {
          if ((event.target as Element | null)?.closest?.("a[href]")) return;
          setOpen(true);
          onOpen?.();
        }}
        onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setOpen(true); onOpen?.(); } }}>
        {fit.scale > 0 && <div aria-hidden data-canvas-preview-layer="" className="[&_a]:pointer-events-auto [&_a]:cursor-pointer" style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: `translate(${fit.x}px, ${fit.y}px) scale(${fit.scale})`, pointerEvents: "none" }}>
          {viewBounds
            ? <div data-canvas-view-clip="" style={{ position: "absolute", left: viewBounds.x, top: viewBounds.y, width: viewBounds.width, height: viewBounds.height, overflow: "hidden" }}>
              <div style={{ position: "absolute", left: -viewBounds.x, top: -viewBounds.y }}>{items}</div>
            </div>
            : items}
        </div>}
      </div>
      <figcaption className="mt-1 flex min-w-0 gap-1.5 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
        <span className="min-w-0 truncate" style={{ color: "var(--ct-fg)" }}>{title}</span>
        <span aria-hidden>·</span>
        <span className="shrink-0">{count}</span>
      </figcaption>
      {open && <CanvasViewer canvas={canvas} layout={layout} title={title} view={view} notice={notice} anchorRef={ref} onClose={() => setOpen(false)} />}
    </figure>
  );
}
