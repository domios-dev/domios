export type CanvasPanDecision = "pan" | "pass";
export type CanvasPanMode = "active" | "ready" | undefined;

/** Middle always pans; Space and Hand override item gestures unless an editor or canvas HTML frame owns focus. */
export function canvasPanDecision({
  button,
  spaceHeld,
  overItem,
  typingFocus,
  tool,
  isTouch = false,
}: {
  button: number;
  spaceHeld: boolean;
  overItem: boolean;
  typingFocus: boolean;
  tool?: "select" | "hand";
  isTouch?: boolean;
}): CanvasPanDecision {
  if (button === 1) return "pan";
  if (button !== 0) return "pass";
  if (spaceHeld) return typingFocus ? "pass" : "pan";
  if (tool === "hand") return typingFocus ? "pass" : "pan";
  if (tool === "select") return isTouch && !overItem ? "pan" : "pass";
  return overItem ? "pass" : "pan";
}

export function canvasPanMode({
  panning,
  spaceHeld,
  typingFocus,
  tool = "select",
}: {
  panning: boolean;
  spaceHeld: boolean;
  typingFocus: boolean;
  tool?: "select" | "hand";
}): CanvasPanMode {
  if (panning) return "active";
  if ((spaceHeld || tool === "hand") && !typingFocus) return "ready";
  return undefined;
}

export function canvasPanCursor(mode: CanvasPanMode): "grabbing" | "grab" | "default" {
  if (mode === "active") return "grabbing";
  if (mode === "ready") return "grab";
  return "default";
}
