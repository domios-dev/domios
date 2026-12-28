export type FloatingPlacement = `${"top" | "bottom" | "left" | "right"}-${"start" | "center" | "end"}`;

export interface AnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface FloatingViewport {
  width: number;
  height: number;
  offsetLeft?: number;
  offsetTop?: number;
}

export interface FloatingPosition {
  top: number;
  left: number;
  maxHeight: number;
  maxWidth: number;
  side: "top" | "bottom" | "left" | "right";
  align: "start" | "center" | "end";
}

export interface FloatingSpacing {
  boundarySelector?: string;
  margin?: number;
  gap?: number;
  keepSide?: boolean;
  /** Shift vertically within the viewport when neither side alone fits the full height. */
  shift?: boolean;
}

/** Below this much room on either side a popover may overlap its anchor rather than shrink to nothing. */
const MIN_USEFUL_HEIGHT = 96;

export function pointAnchor(x: number, y: number): AnchorRect {
  return { left: x, right: x, top: y, bottom: y };
}

export function anchoredPopoverPosition(
  anchor: AnchorRect,
  size: { width: number; height: number },
  viewport: FloatingViewport,
  placement: FloatingPlacement = "bottom-start",
  { margin = 8, gap = 4, keepSide = false, shift = false }: FloatingSpacing = {},
): FloatingPosition {
  const leftEdge = (viewport.offsetLeft ?? 0) + margin;
  const topEdge = (viewport.offsetTop ?? 0) + margin;
  const rightEdge = (viewport.offsetLeft ?? 0) + viewport.width - margin;
  const bottomEdge = (viewport.offsetTop ?? 0) + viewport.height - margin;
  const maxWidth = Math.max(0, rightEdge - leftEdge);
  const screenHeight = Math.max(0, bottomEdge - topEdge);

  const align = placement.endsWith("end") ? "end" : placement.endsWith("center") ? "center" : "start";

  if (placement.startsWith("left") || placement.startsWith("right")) {
    const leftRoom = anchor.left - gap - leftEdge;
    const rightRoom = rightEdge - (anchor.right + gap);
    const preferred = placement.startsWith("left") ? "left" : "right";
    const preferredRoom = preferred === "left" ? leftRoom : rightRoom;
    const otherRoom = preferred === "left" ? rightRoom : leftRoom;
    const side: "left" | "right" =
      keepSide || preferredRoom >= size.width || preferredRoom >= otherRoom
        ? preferred
        : preferred === "left"
          ? "right"
          : "left";
    const sideRoom = Math.max(0, side === preferred ? preferredRoom : otherRoom);
    const clampedMaxWidth = Math.max(0, Math.min(maxWidth, sideRoom || maxWidth));
    const width = Math.min(size.width, clampedMaxWidth);
    const height = Math.min(size.height, screenHeight);
    const anchoredLeft = side === "left" ? anchor.left - gap - width : anchor.right + gap;
    const left = Math.max(leftEdge, Math.min(anchoredLeft, rightEdge - width));
    const anchoredTop =
      align === "start"
        ? anchor.top
        : align === "end"
          ? anchor.bottom - height
          : (anchor.top + anchor.bottom - height) / 2;
    const top = Math.max(topEdge, Math.min(anchoredTop, bottomEdge - height));
    return { top, left, maxHeight: screenHeight, maxWidth: clampedMaxWidth, side, align };
  }

  const belowRoom = bottomEdge - (anchor.bottom + gap);
  const aboveRoom = anchor.top - gap - topEdge;
  const preferred = placement.startsWith("top") ? "top" : "bottom";
  const preferredRoom = preferred === "top" ? aboveRoom : belowRoom;
  const otherRoom = preferred === "top" ? belowRoom : aboveRoom;
  const constrainSide = keepSide && preferredRoom >= MIN_USEFUL_HEIGHT;
  const fitsPreferred = preferredRoom >= size.height;
  const fitsOther = !constrainSide && otherRoom >= size.height;
  const side = constrainSide || fitsPreferred || preferredRoom >= otherRoom
    ? preferred
    : preferred === "top" ? "bottom" : "top";
  const chosenRoom = side === preferred ? preferredRoom : otherRoom;
  const shouldShift = shift && !constrainSide && !fitsPreferred && !fitsOther && screenHeight > chosenRoom;
  const room = constrainSide
    ? preferredRoom
    : shouldShift
      ? screenHeight
      : Math.max(chosenRoom, Math.min(size.height, MIN_USEFUL_HEIGHT));
  const placedHeight = Math.max(0, Math.min(size.height, room, screenHeight));
  const anchoredTop = side === "top" ? anchor.top - gap - placedHeight : anchor.bottom + gap;
  const top = Math.max(topEdge, Math.min(anchoredTop, bottomEdge - placedHeight));
  const maxHeight = shift ? Math.max(0, Math.min(room, bottomEdge - top)) : placedHeight;

  const width = Math.min(size.width, maxWidth);
  const anchoredLeft = align === "start" ? anchor.left
    : align === "end" ? anchor.right - width
    : (anchor.left + anchor.right - width) / 2;
  const left = Math.max(leftEdge, Math.min(anchoredLeft, rightEdge - width));
  return { top, left, maxHeight, maxWidth, side, align };
}
