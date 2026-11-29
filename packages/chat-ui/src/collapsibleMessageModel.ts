import type { CSSProperties } from "react";

export const ASSISTANT_MESSAGE_MAX_HEIGHT_PX = 1100;
export const ASSISTANT_MESSAGE_FADE_HEIGHT_PX = 72;

export function shouldCollapseMessage(
  contentHeight: number,
  maxHeightPx = ASSISTANT_MESSAGE_MAX_HEIGHT_PX,
): boolean {
  return Number.isFinite(contentHeight) && contentHeight > maxHeightPx + 1;
}

export function collapsibleBodyLayout(maxHeightPx: number, collapsed: boolean): CSSProperties {
  if (!collapsed) return {};
  const fadeMask = `linear-gradient(to bottom, black calc(100% - ${ASSISTANT_MESSAGE_FADE_HEIGHT_PX}px), transparent)`;
  return {
    maxHeight: `${maxHeightPx}px`,
    overflowY: "hidden",
    maskImage: fadeMask,
    WebkitMaskImage: fadeMask,
  };
}

export function formatStreamingLength(charCount?: number): string | null {
  if (charCount == null || !Number.isFinite(charCount) || charCount <= 0) return null;
  if (charCount < 1000) return `${Math.round(charCount)} chars`;
  return `${(charCount / 1000).toFixed(1)}k chars`;
}

export interface CollapsibleBarInput {
  overflowing: boolean;
  expanded: boolean;
  streaming: boolean;
  contentLength?: number;
}

export interface CollapsibleBarView {
  visible: boolean;
  isCollapsed: boolean;
  toggleLabel: "Full view" | "Collapse";
  showStreamingIndicator: boolean;
  streamingDetail: string | null;
}

export function collapsibleBarView({
  overflowing,
  expanded,
  streaming,
  contentLength,
}: CollapsibleBarInput): CollapsibleBarView {
  const visible = overflowing || expanded;
  const isCollapsed = overflowing && !expanded;
  const showStreamingIndicator = streaming && visible;
  return {
    visible,
    isCollapsed,
    toggleLabel: expanded ? "Collapse" : "Full view",
    showStreamingIndicator,
    streamingDetail: showStreamingIndicator ? formatStreamingLength(contentLength) : null,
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
