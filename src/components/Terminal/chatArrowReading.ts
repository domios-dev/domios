export const CHAT_ARROW_READING_STEP = 40;

interface ReadingRect {
  top: number;
  bottom: number;
}

export function chatArrowReading(view: ReadingRect, next: ReadingRect | null, direction: -1 | 1): {
  kind: "scroll" | "move";
  delta: number;
} {
  const edge = next && (direction > 0 ? next.top : next.bottom);
  if (!next || edge == null || edge < view.top || edge > view.bottom) {
    return { kind: "scroll", delta: direction * CHAT_ARROW_READING_STEP };
  }
  const delta = direction > 0
    ? Math.min(CHAT_ARROW_READING_STEP, Math.max(0, next.bottom - view.bottom))
    : Math.max(-CHAT_ARROW_READING_STEP, Math.min(0, next.top - view.top));
  return { kind: "move", delta };
}
