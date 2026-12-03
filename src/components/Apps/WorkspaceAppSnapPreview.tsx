import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { EdgeSnapResult, SnapPreviewRect, StickyEdgeAnchor } from "./workspaceAppEdgeSnapModel";
import "./appWindowMotion.css";

interface DisplayedGhost {
  kind: "dock" | "stick" | "split";
  edge: string;
  full: boolean;
  rect: SnapPreviewRect;
}

function sameDisplayedGhost(a: DisplayedGhost | null, b: DisplayedGhost | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.edge === b.edge &&
    a.full === b.full &&
    a.rect.left === b.rect.left &&
    a.rect.top === b.rect.top &&
    a.rect.width === b.rect.width &&
    a.rect.height === b.rect.height
  );
}

function toDisplayedGhost(snap: EdgeSnapResult): DisplayedGhost | null {
  if (snap.kind === "dock") {
    return {
      kind: "dock",
      edge: `dock-${snap.zone}`,
      full: snap.full,
      rect: snap.previewRect,
    };
  }
  if (snap.kind === "split") {
    return { kind: "split", edge: `split-${snap.region}`, full: false, rect: snap.previewRect };
  }
  if (snap.kind === "stick") {
    return {
      kind: "stick",
      edge: snap.anchor,
      full: false,
      rect: snap.previewRect,
    };
  }
  return null;
}

export function borderRadiusForSnap(kind: DisplayedGhost["kind"], edge: string): string {
  if (kind !== "stick") return "var(--ct-radius-md, 8px)";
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
  const nodeRef = useRef<HTMLDivElement | null>(null);

  const snapKind = snap.kind;
  const snapEdge =
    snap.kind === "dock"
      ? `dock-${snap.zone}`
      : snap.kind === "stick"
        ? snap.anchor
        : snap.kind === "split"
          ? `split-${snap.region}`
          : "";
  const snapFull = snap.kind === "dock" ? snap.full : false;
  const snapLeft = snap.kind === "none" ? 0 : snap.previewRect.left;
  const snapTop = snap.kind === "none" ? 0 : snap.previewRect.top;
  const snapWidth = snap.kind === "none" ? 0 : snap.previewRect.width;
  const snapHeight = snap.kind === "none" ? 0 : snap.previewRect.height;

  useEffect(() => {
    if (snapKind !== "none") {
      const next: DisplayedGhost = {
        kind: snapKind,
        edge: snapEdge,
        full: snapFull,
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
  }, [snapKind, snapEdge, snapFull, snapLeft, snapTop, snapWidth, snapHeight, dragActive, displayed]);

  useEffect(() => {
    if (!exiting) return;
    const node = nodeRef.current;
    if (!node || typeof node.getAnimations !== "function") return;
    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return;
      const opacity = Number.parseFloat(window.getComputedStyle(node).opacity);
      if (Number.isFinite(opacity) && opacity <= 0.01 && node.getAnimations().length === 0) {
        setDisplayed(null);
        setExiting(false);
      }
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [exiting]);

  if (!displayed) return null;

  const style: CSSProperties = {
    left: `${displayed.rect.left}px`,
    top: `${displayed.rect.top}px`,
    width: `${displayed.rect.width}px`,
    height: `${displayed.rect.height}px`,
    borderRadius: borderRadiusForSnap(displayed.kind, displayed.edge),
  };

  const clearIfExiting = (propertyName: string) => {
    if (exiting && propertyName === "opacity") {
      setDisplayed(null);
      setExiting(false);
    }
  };

  return (
    <div
      ref={nodeRef}
      data-testid="workspace-app-snap-preview"
      data-snap-kind={displayed.kind}
      data-snap-edge={displayed.edge}
      data-dock-zone={displayed.kind === "dock" ? displayed.edge.slice(5) : undefined}
      data-snap-full={displayed.full ? "true" : undefined}
      data-state={exiting ? "exiting" : "active"}
      className={`workspace-app-snap-ghost${displayed.full ? " is-full" : ""}`}
      style={style}
      aria-hidden="true"
      onTransitionEnd={(event) => clearIfExiting(event.propertyName)}
      onTransitionCancel={(event) => clearIfExiting(event.propertyName)}
    />
  );
}
