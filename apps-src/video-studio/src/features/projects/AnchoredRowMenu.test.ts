import { describe, expect, it } from 'vitest';
import { anchoredMenuPosition } from './AnchoredRowMenu';

const viewport = { width: 900, height: 600 };

describe('anchoredMenuPosition', () => {
  it('opens under its button, right edges aligned', () => {
    expect(anchoredMenuPosition({ top: 100, bottom: 124, right: 620 }, 180, viewport)).toEqual({ top: 128, right: 280 });
  });

  it('opens above the button when the menu would run off the bottom (the last row of a long list)', () => {
    expect(anchoredMenuPosition({ top: 480, bottom: 504, right: 620 }, 180, viewport)).toEqual({ top: 296, right: 280 });
  });

  it('never leaves the window when there is no room either way', () => {
    const position = anchoredMenuPosition({ top: 60, bottom: 84, right: 899 }, 580, viewport);
    expect(position.top).toBe(8);
    expect(position.right).toBe(8);
  });
});
