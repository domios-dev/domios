/** What the document says about the drag; none of it relies on paired enter/leave events. */
export type DragSignal =
  | { type: "over"; files: boolean; inside: boolean }
  | { type: "leave"; leftSurface: boolean }
  | { type: "drop" | "dragend" | "interrupted" | "idle" };

/** `dragover` repeats about every 50ms during a live drag; silence this long means it ended without telling us. */
export const DRAG_IDLE_LIMIT_MS = 2000;

/** True while a file drag is over the drop surface. */
export function dragSessionActive(active: boolean, signal: DragSignal): boolean {
  switch (signal.type) {
    case "over": return signal.inside && (signal.files || active);
    case "leave": return active && !signal.leftSurface;
    default: return false;
  }
}
