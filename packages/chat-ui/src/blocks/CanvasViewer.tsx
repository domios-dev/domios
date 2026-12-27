import { useContext, useRef, type RefObject } from "react";
import { t, type DsCanvas } from "@codeterm/chat-core";
import { FullscreenOverlay } from "../FullscreenOverlay";
import { useChatRowUiScope } from "../chatRowUiState";
import { CanvasSourceContext } from "./canvasItems";
import type { CanvasLayout } from "./canvasBlockModel";
import { CanvasBoardSurface } from "./CanvasBoardSurface";

export function CanvasViewer({ canvas, layout, title, view, notice, anchorRef, onClose }: {
  canvas: DsCanvas;
  layout: CanvasLayout;
  title: string;
  /** A named view the viewer opens on. */
  view?: string;
  /** Explains a board shown with an error over the last good version. */
  notice?: { text: string; reason?: string };
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const row = useChatRowUiScope();
  const src = useContext(CanvasSourceContext);
  return (
    <FullscreenOverlay panelRef={panelRef} closeButton={false} label={t("Canvas {title}", { title })} onClose={onClose} returnFocusRef={anchorRef}>
      <CanvasBoardSurface
        canvas={canvas}
        layout={layout}
        title={title}
        view={view}
        memoryKey={src === undefined ? undefined : [row ?? "", src, view ?? ""].join("\0")}
        notice={notice}
        mode="modal"
        onClose={onClose}
        className="-m-2"
        testId="chat-canvas-viewer"
      />
    </FullscreenOverlay>
  );
}
