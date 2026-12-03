import type { ViewportTransform } from "@codeterm/canvas-camera";

const BASE_SPACING = 32;
const MIN_SCREEN_SPACING = 20;
const FADE_START_SCALE = 0.75;
const FADE_END_SCALE = 0.25;
const MIN_DOT_OPACITY = 0.35;

export function canvasGrid(transform: ViewportTransform) {
  const baseSpacing = BASE_SPACING * transform.scale;
  const spacing = baseSpacing * 2 ** Math.ceil(Math.log2(MIN_SCREEN_SPACING / baseSpacing));
  const fadeT = Math.max(0, Math.min(1, (transform.scale - FADE_END_SCALE) / (FADE_START_SCALE - FADE_END_SCALE)));
  return {
    spacing,
    radius: Math.max(0.75, Math.min(1.1, 0.85 * transform.scale)),
    opacity: MIN_DOT_OPACITY + fadeT * (1 - MIN_DOT_OPACITY),
    x: transform.x - spacing / 2,
    y: transform.y - spacing / 2,
  };
}
