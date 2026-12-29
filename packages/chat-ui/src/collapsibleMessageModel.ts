import type { CSSProperties } from "react";

export const ASSISTANT_MESSAGE_MAX_HEIGHT_PX = 1100;
export const ASSISTANT_MESSAGE_FADE_HEIGHT_PX = 72;

export function shouldCollapseMessage(
  contentHeight: number,
  maxHeightPx = ASSISTANT_MESSAGE_MAX_HEIGHT_PX,
): boolean {
  return Number.isFinite(contentHeight) && contentHeight > maxHeightPx + 1;
}

export function collapsibleBodyLayout(maxHeightPx: number, collapsed: boolean, capHeight = collapsed): CSSProperties {
  if (!collapsed && !capHeight) return {};
  const layout: CSSProperties = {
    maxHeight: `${maxHeightPx}px`,
    overflowY: "hidden",
  };
  if (!collapsed) return layout;
  const fadeMask = `linear-gradient(to bottom, black calc(100% - ${ASSISTANT_MESSAGE_FADE_HEIGHT_PX}px), transparent)`;
  return {
    ...layout,
    maskImage: fadeMask,
    WebkitMaskImage: fadeMask,
  };
}

export interface CollapsibleBarInput {
  overflowing: boolean;
  expanded: boolean;
}

export interface CollapsibleBarView {
  visible: boolean;
  isCollapsed: boolean;
  toggleLabel: "Full view" | "Collapse";
}

export function collapsibleBarView({
  overflowing,
  expanded,
}: CollapsibleBarInput): CollapsibleBarView {
  const visible = overflowing || expanded;
  const isCollapsed = overflowing && !expanded;
  return {
    visible,
    isCollapsed,
    toggleLabel: expanded ? "Collapse" : "Full view",
  };
}

export function collapseScrollTopAdjustment({
  beforeButtonTop,
  afterButtonTop,
  scrollTop,
}: {
  beforeButtonTop: number;
  afterButtonTop: number;
  scrollTop: number;
}): number | null {
  if (scrollTop <= 0) return null;
  const delta = afterButtonTop - beforeButtonTop;
  if (!Number.isFinite(delta) || delta >= -1) return null;
  return Math.max(0, Math.round(scrollTop + delta));
}
