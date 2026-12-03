import { useRef, type RefObject } from "react";
import type { DsCanvas } from "@codeterm/chat-core";
import { FullscreenOverlay } from "../FullscreenOverlay";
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
  return (
    <FullscreenOverlay panelRef={panelRef} closeButton={false} label={`Canvas ${title}`} onClose={onClose} returnFocusRef={anchorRef}>
      <CanvasBoardSurface
        canvas={canvas}
        layout={layout}
        title={title}
        view={view}
        notice={notice}
        mode="modal"
        onClose={onClose}
        className="-m-2"
        testId="chat-canvas-viewer"
      />
    </FullscreenOverlay>
  );
}
