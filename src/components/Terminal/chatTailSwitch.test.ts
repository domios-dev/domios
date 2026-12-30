import test from "node:test";
import assert from "node:assert/strict";
import { resolveInitialViewportHeight } from "./useMountedChatWindow";

test("resolveInitialViewportHeight prefers measured scroller height and falls back to window.innerHeight", () => {
  const fakeEl = { clientHeight: 640 } as HTMLElement;
  assert.equal(resolveInitialViewportHeight(fakeEl), 640);
  const zeroEl = { clientHeight: 0 } as HTMLElement;
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: { innerHeight: number } }).window = { innerHeight: 812 };
  try {
    assert.equal(resolveInitialViewportHeight(zeroEl), 812);
    assert.equal(resolveInitialViewportHeight(null), 812);
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});
