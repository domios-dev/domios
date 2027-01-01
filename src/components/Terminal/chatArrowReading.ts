export const CHAT_ARROW_READING_STEP = 40;

export interface ReadingRect {
  top: number;
  bottom: number;
}

export function chatArrowReading(view: ReadingRect, parts: readonly (ReadingRect & { id: string })[], focused: string, direction: -1 | 1): {
  kind: "scroll" | "move";
  delta: number;
  id?: string;
} {
  const at = parts.findIndex(part => part.id === focused), current = parts[at], next = at < 0 ? undefined : parts[at + direction];
  const visible = parts.filter(part => part.bottom > view.top && part.top < view.bottom);
  if (!visible.includes(current) || next && (direction > 0 ? next.bottom <= view.top : next.top >= view.bottom)) {
    if (direction < 0) visible.reverse();
    const target = visible.find(part => direction > 0 ? part.top >= view.top : part.bottom <= view.bottom)
      ?? visible.find(part => part.top <= view.top && part.bottom >= view.bottom) ?? visible[0];
    if (target && (target.id !== focused || target.top > view.top || target.bottom < view.bottom)) {
      return { kind: "move", id: target.id, delta: 0 };
    }
  }
  const edge = next && (direction > 0 ? next.top : next.bottom);
  if (!next || edge == null || edge < view.top || edge > view.bottom) {
    return { kind: "scroll", delta: direction * CHAT_ARROW_READING_STEP };
  }
  const delta = direction > 0
    ? Math.min(CHAT_ARROW_READING_STEP, Math.max(0, next.bottom - view.bottom))
    : Math.max(-CHAT_ARROW_READING_STEP, Math.min(0, next.top - view.top));
  return { kind: "move", id: next.id, delta };
}

export function chatReadingIntent(top: number, maximum: number, delta: number, repeat: boolean) {
  const step = delta > 0 ? Math.min(delta, Math.max(0, maximum - top)) : Math.max(delta, -top);
  return Math.abs(step) < 1 ? null : { kind: "reading" as const, delta: step, reset: !repeat };
}
