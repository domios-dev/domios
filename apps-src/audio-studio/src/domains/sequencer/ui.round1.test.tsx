// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSelection } from '../../app/selection';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { computeNotesFitScrollTop, PianoRollPanel } from './ui';

const stubApi: UiApi = {
  url: (p) => `./api/${p}`,
  get: async () => ({}) as never,
  getText: async () => '',
  post: async () => ({}) as never,
  ops: async () => {
    throw new Error('owner read-only');
  },
};

function makeDoc(): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 5,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: {},
    samples: [],
    instruments: [
      { id: 'ins1', name: 'Bell', engine: 'additive', params: {}, version: 1 },
      { id: 'ins2', name: 'Bass', engine: 'subtractive', params: {}, version: 1 },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Bell motif',
        instrumentId: 'ins1',
        lengthBeats: 16,
        notes: [
          { id: 'n1', pitch: 59, startBeat: 0, durBeats: 1, velocity: 0.9 },
          { id: 'n2', pitch: 60, startBeat: 1, durBeats: 1, velocity: 0.8 },
          { id: 'n3', pitch: 62, startBeat: 2, durBeats: 1, velocity: 0.85 },
          { id: 'n4', pitch: 64, startBeat: 4, durBeats: 2, velocity: 0.8 },
          { id: 'n5', pitch: 79, startBeat: 8, durBeats: 1, velocity: 0.9 },
        ],
      },
      {
        id: 'pat2',
        name: 'Bass line',
        instrumentId: 'ins2',
        lengthBeats: 8,
        notes: [
          { id: 'n6', pitch: 36, startBeat: 2, durBeats: 2, velocity: 0.9 },
          { id: 'n7', pitch: 38, startBeat: 4, durBeats: 2, velocity: 0.8 },
        ],
      },
    ],
    sections: [],
    lanes: [
      {
        id: 'lane1',
        name: 'Lead bell',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: 0,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'lead',
      },
      {
        id: 'lane2',
        name: 'Bass',
        kind: 'instrument',
        instrumentId: 'ins2',
        gainDb: -2,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'bass',
      },
    ],
    clips: [
      {
        id: 'clip1',
        laneId: 'lane1',
        startBeat: 0,
        lengthBeats: 16,
        source: { kind: 'pattern', patternId: 'pat1' },
        offsetBeats: 0,
        loop: false,
        gainDb: 0,
      },
      {
        id: 'clip2',
        laneId: 'lane2',
        startBeat: 0,
        lengthBeats: 16,
        source: { kind: 'pattern', patternId: 'pat2' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
    ],

  };
}

beforeEach(() => {
  useSelection.getState().set(null);
});

afterEach(() => {
  cleanup();
});

describe('PianoRollPanel (visual review round 1 items 2, 5, 6, 9, 10, 15, 16)', () => {
  it('draws notes in the lane hue on a token grid, keeps accent for selection/playhead, and uses neutral pattern segments', () => {
    const doc = makeDoc();
    const { container } = render(
      <PianoRollPanel slug="demo" doc={doc} revision={5} changedIds={new Set()} api={stubApi} />,
    );

    // No duplicate inner "Piano roll" heading (the tab already carries the title)
    expect(screen.queryByRole('heading', { name: 'Piano roll' })).toBeNull();
    expect(screen.queryByText('Piano roll')).toBeNull();
    expect(screen.getByRole('region', { name: 'Piano roll' })).toBeTruthy();

    // Item 9: neutral selected pattern segment (NOT accent filled)
    const pat1Btn = container.querySelector('[data-agent-id="pattern:pat1"]') as HTMLButtonElement;
    expect(pat1Btn.getAttribute('aria-pressed')).toBe('true');
    expect(pat1Btn.style.backgroundColor).not.toContain('--ct-accent');
    expect(pat1Btn.style.backgroundColor).toContain('--ct-bg-active');

    // Items 5 & 16: formatted pattern meta ("4 bars · 5 notes")
    expect(container.textContent).toContain('4 bars · 5 notes');

    // Item 2: notes drawn in lane 0 hue (--aus-hue-0), not accent
    const n1 = container.querySelector('[data-agent-id="n1"]')!;
    expect(n1.getAttribute('data-lane-hue')).toBe('0');
    expect(n1.getAttribute('fill')).toBe('var(--aus-hue-0)');

    // Selection uses accent stroke while keeping lane hue fill
    fireEvent.click(n1);
    expect(n1.getAttribute('fill')).toBe('var(--aus-hue-0)');
    expect(n1.getAttribute('stroke')).toBe('var(--ct-accent)');

    // Item 6: grid rows use --ct-bg / --ct-surface tokens only
    const rowRects = Array.from(container.querySelectorAll('svg rect:not([role="button"])'));
    expect(rowRects.length).toBeGreaterThan(0);
    for (const r of rowRects) {
      expect(['var(--ct-bg)', 'var(--ct-surface)']).toContain(r.getAttribute('fill'));
    }

    // Switching to pat2 uses lane 1 hue (--aus-hue-1)
    fireEvent.click(container.querySelector('[data-agent-id="pattern:pat2"]')!);
    const n6 = container.querySelector('[data-agent-id="n6"]')!;
    expect(n6.getAttribute('data-lane-hue')).toBe('1');
    expect(n6.getAttribute('fill')).toBe('var(--aus-hue-1)');
    expect(container.textContent).toContain('2 bars · 2 notes');

    // Item 10: loop overlay uses neutral band with accent edges
    fireEvent(
      window,
      new CustomEvent('aus:playhead', {
        detail: { beat: 1, sec: 0.5, playing: true, loop: { startBeat: 0, endBeat: 4, on: true }, source: 'project' },
      }),
    );
    const loopRange = screen.getByTestId('piano-roll-loop-range');
    expect(loopRange.style.background).toContain('--aus-loop-band');
    expect(loopRange.style.borderLeft).toContain('--aus-loop-edge');
  });

  it('computes scrollTop to fit notes and opens scrolled to fit its notes', () => {
    // 25 rows (500px tall), notes near rows 10..14, viewport 180px -> centers around row 12
    const top = computeNotesFitScrollTop([10, 12, 14], 25, 180);
    expect(top).toBeGreaterThan(100);
    expect(top).toBeLessThan(260);

    // Tall note span -> aligns top note near top with 1 row margin
    const tallTop = computeNotesFitScrollTop([5, 22], 28, 160);
    expect(tallTop).toBe(80); // (5 - 1) * 20

    // Live DOM scroll check when viewport height is smaller than grid
    const doc = makeDoc();
    const { container } = render(
      <PianoRollPanel slug="demo" doc={doc} revision={5} changedIds={new Set()} api={stubApi} />,
    );
    const scrollEl = screen.getByTestId('piano-roll-scroll');
    Object.defineProperty(scrollEl, 'clientHeight', { value: 140, configurable: true });

    // Switch pattern to trigger layout effect with populated clientHeight
    fireEvent.click(container.querySelector('[data-agent-id="pattern:pat2"]')!);
    // pat2 starts at beat 2 -> horizontal scroll opens to bring beat 2 into view
    expect(scrollEl.scrollLeft).toBeGreaterThan(0);
  });
});
