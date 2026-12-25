import { anchoredPopoverPosition, pointAnchor } from "../floatingPosition";
import { t, msg } from "../../../i18n";

export interface AreaPoint {
  x: number;
  y: number;
}

export interface AreaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PopoverAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ElementKind = "link" | "button" | "image" | "heading" | "input" | "text";

export interface ElementCard {
  kind: ElementKind;
  name: string;
  path: string;
}

export const SNIP_HINT = msg("Drag to select an area · Esc to cancel");
export const SNIP_MIN_SIDE = 4;
export const SNIP_DIALOG_LABEL = msg("Ask about this area");
export const SNIP_IMAGE_LABEL = msg("screenshot");
export const ASK_POPOVER_SIZE = { width: 340, height: 200 } as const;
const ASK_POPOVER_GAP = 12;
const ASK_POPOVER_MARGIN = 8;

export function clampPointToRect(point: AreaPoint, rect: AreaRect): AreaPoint {
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return {
    x: clamp(point.x, rect.x, rect.x + rect.width),
    y: clamp(point.y, rect.y, rect.y + rect.height),
  };
}

export function frameRectFromDrag(start: AreaPoint, end: AreaPoint): AreaRect {
  const x = Math.round(Math.min(start.x, end.x));
  const y = Math.round(Math.min(start.y, end.y));
  const right = Math.round(Math.max(start.x, end.x));
  const bottom = Math.round(Math.max(start.y, end.y));
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

export function askDialogLabel(card: ElementCard): string {
  return t("Ask about {name}", { name: card.name });
}

export function askPlaceholder(owner: string): string {
  return t("Ask {owner}…", { owner });
}

export function snipPlaceholder(owner: string): string {
  const trimmed = owner.trim();
  return trimmed ? t("Ask {trimmed} about this area", { trimmed }) : t("Ask about this area");
}

export function snipSizeLabel(rect: Pick<AreaRect, "width" | "height">): string {
  return `${rect.width} × ${rect.height}`;
}

export function withTranscripts(comment: string, transcripts: readonly string[]): string {
  return [comment, ...transcripts].map((part) => part.trim()).filter(Boolean).join("\n\n");
}

export function askPopoverPosition(anchor: PopoverAnchor): { left: number; top: number } {
  const { left, top } = anchoredPopoverPosition(
    pointAnchor(anchor.x + ASK_POPOVER_GAP, anchor.y),
    ASK_POPOVER_SIZE,
    { width: anchor.width, height: anchor.height },
    "bottom-start",
    { margin: ASK_POPOVER_MARGIN, gap: ASK_POPOVER_GAP },
  );
  return { left, top };
}
