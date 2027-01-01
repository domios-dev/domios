import type { ReadingRect } from "./chatArrowReading";

export function chatReadingRect(element: HTMLElement, surface: HTMLElement): ReadingRect | null {
  let { top, bottom } = element.getBoundingClientRect();
  for (let parent = element.parentElement; parent && parent !== surface; parent = parent.parentElement) {
    if (!/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowY)) continue;
    const edge = parent.getBoundingClientRect().top + parent.clientTop;
    top = Math.max(top, edge);
    bottom = Math.min(bottom, edge + parent.clientHeight);
  }
  return bottom > top ? { top, bottom } : null;
}
