import { useEffect, useState, type CSSProperties } from "react";
import type { EdgeSnapResult, SnapPreviewRect, StickyEdgeAnchor } from "./workspaceAppEdgeSnapModel";
import "./appWindowMotion.css";

interface DisplayedGhost {
  kind: "dock-right" | "stick";
  edge: string;
  rect: SnapPreviewRect;
}

function sameDisplayedGhost(a: DisplayedGhost | null, b: DisplayedGhost | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.edge === b.edge &&
    a.rect.left === b.rect.left &&
    a.rect.top === b.rect.top &&
    a.rect.width === b.rect.width &&
    a.rect.height === b.rect.height
  );
}

function toDisplayedGhost(snap: EdgeSnapResult): DisplayedGhost | null {
  if (snap.kind === "dock-right") {
    return {
      kind: "dock-right",
      edge: `dock-right-${snap.position}`,
      rect: snap.previewRect,
    };
  }
  if (snap.kind === "stick") {
    return {
      kind: "stick",
      edge: snap.anchor,
      rect: snap.previewRect,
    };
  }
  return null;
}

export function borderRadiusForSnap(kind: "dock-right" | "stick", edge: string): string {
  if (kind === "dock-right") return "0px";
  switch (edge as StickyEdgeAnchor) {
    case "left":
      return "0px 12px 12px 0px";
    case "top":
      return "0px 0px 12px 12px";
    case "bottom":
      return "12px 12px 0px 0px";
    case "top-left":
      return "0px 0px 12px 0px";
    case "bottom-left":
      return "0px 12px 0px 0px";
    default:
      return "12px";
  }
}

export interface WorkspaceAppSnapPreviewProps {
  snap: EdgeSnapResult;
  dragActive: boolean;
}

export function WorkspaceAppSnapPreview({ snap, dragActive }: WorkspaceAppSnapPreviewProps) {
  const [displayed, setDisplayed] = useState<DisplayedGhost | null>(() => toDisplayedGhost(snap));
  const [exiting, setExiting] = useState(false);

  const snapKind = snap.kind;
  const snapEdge =
    snap.kind === "dock-right"
      ? `dock-right-${snap.position}`
      : snap.kind === "stick"
        ? snap.anchor
        : "";
  const snapLeft = snap.kind === "none" ? 0 : snap.previewRect.left;
  const snapTop = snap.kind === "none" ? 0 : snap.previewRect.top;
  const snapWidth = snap.kind === "none" ? 0 : snap.previewRect.width;
  const snapHeight = snap.kind === "none" ? 0 : snap.previewRect.height;

  useEffect(() => {
    if (snapKind !== "none") {
      const next: DisplayedGhost = {
        kind: snapKind,
        edge: snapEdge,
        rect: { left: snapLeft, top: snapTop, width: snapWidth, height: snapHeight },
      };
      setDisplayed((prev) => (sameDisplayedGhost(prev, next) ? prev : next));
      setExiting(false);
      return;
    }
    if (!dragActive) {
      setDisplayed(null);
      setExiting(false);
      return;
    }
    setExiting((prev) => (displayed ? true : prev));
  }, [snapKind, snapEdge, snapLeft, snapTop, snapWidth, snapHeight, dragActive, displayed]);

  if (!displayed) return null;

  const style: CSSProperties = {
    left: `${displayed.rect.left}px`,
    top: `${displayed.rect.top}px`,
    width: `${displayed.rect.width}px`,
    height: `${displayed.rect.height}px`,
    borderRadius: borderRadiusForSnap(displayed.kind, displayed.edge),
  };

  return (
    <div
      data-testid="workspace-app-snap-preview"
      data-snap-kind={displayed.kind}
      data-snap-edge={displayed.edge}
      data-state={exiting ? "exiting" : "active"}
      className="workspace-app-snap-ghost"
      style={style}
      aria-hidden="true"
      onTransitionEnd={(event) => {
        if (exiting && event.propertyName === "opacity") {
          setDisplayed(null);
          setExiting(false);
        }
      }}
    />
  );
}
