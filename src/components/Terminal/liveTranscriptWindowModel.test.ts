import { afterEach, describe, expect, it } from "vitest";
import {
  clearRememberedLiveTranscriptRect,
  computeComposerAnchoredFloatingRect,
  LIVE_TRANSCRIPT_COMPOSER_GAP_PX,
  LIVE_TRANSCRIPT_DEFAULT_HEIGHT,
  LIVE_TRANSCRIPT_DEFAULT_WIDTH,
  LIVE_TRANSCRIPT_SHELL_MARGIN_PX,
  readRememberedLiveTranscriptRect,
  saveRememberedLiveTranscriptRect,
} from "./liveTranscriptWindowModel";

afterEach(() => {
  clearRememberedLiveTranscriptRect();
});

describe("liveTranscriptWindowModel", () => {
  it("anchors 420x440 right-aligned with composer and 12px above composer top", () => {
    const shell = { left: 240, top: 40, width: 1040, height: 760 };
    const composer = { left: 320, top: 690, right: 1220, bottom: 770, width: 900, height: 80 };
    const rect = computeComposerAnchoredFloatingRect(composer, shell);

    expect(rect).toEqual({
      x: 1220 - LIVE_TRANSCRIPT_DEFAULT_WIDTH,
      y: 690 - LIVE_TRANSCRIPT_DEFAULT_HEIGHT - LIVE_TRANSCRIPT_COMPOSER_GAP_PX,
      width: LIVE_TRANSCRIPT_DEFAULT_WIDTH,
      height: LIVE_TRANSCRIPT_DEFAULT_HEIGHT,
    });
  });

  it("clamps inside shell bounds with an 8px margin on small shells", () => {
    const shell = { left: 200, top: 32, width: 500, height: 480 };
    const composer = { left: 220, top: 410, right: 500, bottom: 480, width: 280, height: 70 };
    const rect = computeComposerAnchoredFloatingRect(composer, shell);

    expect(rect.x).toBeGreaterThanOrEqual(shell.left + LIVE_TRANSCRIPT_SHELL_MARGIN_PX);
    expect(rect.y).toBeGreaterThanOrEqual(shell.top + LIVE_TRANSCRIPT_SHELL_MARGIN_PX);
    expect(rect.x + rect.width).toBeLessThanOrEqual(shell.left + shell.width - LIVE_TRANSCRIPT_SHELL_MARGIN_PX);
    expect(rect.y + rect.height).toBeLessThanOrEqual(shell.top + shell.height - LIVE_TRANSCRIPT_SHELL_MARGIN_PX);
  });

  it("persists and recalls a user-moved floating rect so it beats the default anchor", () => {
    expect(readRememberedLiveTranscriptRect()).toBeNull();
    saveRememberedLiveTranscriptRect({ x: 310, y: 120, width: 460, height: 500 });
    expect(readRememberedLiveTranscriptRect()).toEqual({ x: 310, y: 120, width: 460, height: 500 });
    clearRememberedLiveTranscriptRect();
    expect(readRememberedLiveTranscriptRect()).toBeNull();
  });
});
