import { describe, expect, it } from 'vitest';
import { CLIP_SEAM_PX, clipBoxWidth, clipCornerRadius, cueCoveredByClip } from './timeline-clip-geometry';

describe('timeline clip boxes at small zoom', () => {
  it('end before the next clip starts, so back-to-back cuts never overlap', () => {
    const zoom = 22; // ~ the owner's 9:16 timeline at Fit
    const a = { startSec: 1.0, durationSec: 0.5 };
    const b = { startSec: 1.5, durationSec: 0.4 };
    expect(a.startSec * zoom + clipBoxWidth(a.durationSec, zoom)).toBeLessThan(b.startSec * zoom);
    expect(clipBoxWidth(4, zoom)).toBe(4 * zoom - CLIP_SEAM_PX);
    expect(clipBoxWidth(0.01, zoom)).toBe(2);
  });

  it('shrink their corners with the box', () => {
    expect(clipCornerRadius(200)).toBe(6);
    expect(clipCornerRadius(9)).toBe(3);
    expect(clipCornerRadius(2)).toBe(0);
    expect(clipCornerRadius(200, 5)).toBe(5);
  });

  it('skip a caption cue the captions clip already carries', () => {
    const clip = [{ startSec: 0, durationSec: 87.6 }];
    expect(cueCoveredByClip({ startSec: 3, endSec: 5 }, clip)).toBe(true);
    expect(cueCoveredByClip({ startSec: 87, endSec: 90 }, clip)).toBe(false);
    expect(cueCoveredByClip({ startSec: 3, endSec: 5 }, [])).toBe(false);
  });
});
