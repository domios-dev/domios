import type { CSSProperties } from "react";
import { t } from "@codeterm/chat-core";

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

export function formatStreamingLength(charCount?: number): string | null {
  if (charCount == null || !Number.isFinite(charCount) || charCount <= 0) return null;
  if (charCount < 1000) return t("{round} chars", { round: Math.round(charCount) });
  return t("{fixed}k chars", { fixed: (charCount / 1000).toFixed(1) });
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
