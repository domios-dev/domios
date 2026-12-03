export interface ToastObstacle { left: number; right: number; top: number; bottom: number; width: number; height: number }

const TOAST_GAP = 6;
const MIN_TOAST_CLEARANCE = 44;

export function toastStackTop(
  host: Pick<ToastObstacle, "left" | "right"> & Partial<Pick<ToastObstacle, "height">>,
  obstacles: readonly ToastObstacle[],
): number {
  const clearance = Math.max(host.height ?? 0, MIN_TOAST_CLEARANCE);
  const inLane = obstacles
    .filter((rect) => rect.width > 0 && rect.height > 0 && rect.right > host.left && rect.left < host.right)
    .sort((a, b) => a.top - b.top);
  let top = TOAST_GAP;
  for (const rect of inLane) {
    if (rect.top < top + clearance && rect.bottom + TOAST_GAP > top) {
      top = Math.max(top, rect.bottom + TOAST_GAP);
    }
  }
  return top;
}
