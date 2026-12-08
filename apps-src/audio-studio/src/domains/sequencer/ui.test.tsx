// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSelection } from '../../app/selection';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import sequencerUi, { formatNoteAriaLabel, PianoRollPanel } from './ui';

const stubUiApi: UiApi = {
  url: (p) => `./api/${p}`,
  get: async () => ({}) as never,
  getText: async () => '',
  post: async () => ({}) as never,
  ops: async () => {
    throw new Error('Piano roll is read-only');
  },
};

function makeUiDoc(): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 3,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 4,
    nextId: {},
    samples: [
      {
        id: 'smp1',
        name: 'kit.wav',
        file: 'media/kit.wav',
        sha256: '1234',
        durationSec: 2,
        sampleRate: 48000,
        channels: 2,
        slices: [
          { id: 'slc1', name: 'Kick', startSec: 0, endSec: 0.3 },
          { id: 'slc2', name: 'Snare', startSec: 0.3, endSec: 0.6 },
        ],
        tags: [],
      },
    ],
    instruments: [
      { id: 'ins1', name: 'Bass', engine: 'subtractive', params: {}, version: 1 },
      {
        id: 'ins2',
        name: 'Kit',
        engine: 'sampler',
        params: {
          map: {
            C1: { slice: 'slc1' },
            D1: { slice: 'slc2' },
          },
        },
        version: 1,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Bass riff',
        instrumentId: 'ins1',
        lengthBeats: 4,
        notes: [
          { id: 'n1', pitch: 28, startBeat: 0, durBeats: 0.5, velocity: 0.9 },
          { id: 'n3', pitch: 28, startBeat: 1, durBeats: 0.5, velocity: 0.7 },
          { id: 'n4', pitch: 31, startBeat: 2, durBeats: 1, velocity: 0.8 },
        ],
      },
      {
        id: 'pat2',
        name: 'Drum kit',
        instrumentId: 'ins2',
        lengthBeats: 4,
        notes: [
          { id: 'n5', pitch: 24, startBeat: 0, durBeats: 0.5, velocity: 0.95 }, // C1 -> Kick
          { id: 'n6', pitch: 26, startBeat: 1, durBeats: 0.5, velocity: 0.85 }, // D1 -> Snare
        ],
      },
    ],
    sections: [],
    lanes: [
      {
        id: 'lane1',
        name: 'Bass',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: 0,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'bass',
      },
      {
        id: 'lane2',
        name: 'Kit',
        kind: 'instrument',
        instrumentId: 'ins2',
        gainDb: 0,
        pan: 0,
        mute: false,
        solo: false,
        stem: 'kit',
      },
    ],
    clips: [
      {
        id: 'clip1',
        laneId: 'lane1',
        startBeat: 0,
        lengthBeats: 8,
        source: { kind: 'pattern', patternId: 'pat1' },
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

describe('PianoRollPanel (happy-dom)', () => {
  it('registers panel in centre-bottom region with sentence-case title', () => {
    expect(sequencerUi.panels).toHaveLength(1);
    expect(sequencerUi.panels[0]).toMatchObject({
      id: 'piano-roll',
      title: 'Piano roll',
      region: 'centre-bottom',
    });
  });

  it('renders notes with data-agent-id and accessible names, and has zero editing controls', () => {
    const doc = makeUiDoc();
    const { container } = render(
      React.createElement(PianoRollPanel, {
        slug: 'demo',
        doc,
        revision: doc.revision,
        changedIds: new Set(['n3']),
        api: stubUiApi,
      }),
    );

    // Exact accessible label check matching spec example
    expect(
      formatNoteAriaLabel(doc.patterns[0].notes[1], 4),
    ).toBe('Note n3, E1, bar 1 beat 2, half beat, velocity 0.7');

    const n1 = container.querySelector('[data-agent-id="n1"]');
    const n3 = container.querySelector('[data-agent-id="n3"]');
    const n4 = container.querySelector('[data-agent-id="n4"]');
    const grid = container.querySelector('svg[aria-label^="Notes grid"]')!;
    expect(grid.querySelector('line')?.getAttribute('stroke')).toBe('var(--aus-grid-hairline)');
    const ruler = container.querySelector('[data-testid="piano-roll-ruler"]')!;
    const lastLabel = ruler.lastElementChild as HTMLElement;
    expect(lastLabel.style.transform).toBe('translateX(-100%)');
    expect(lastLabel.className).toContain('whitespace-nowrap');
    expect(n1).not.toBeNull();
    expect(n3).not.toBeNull();
    expect(n4).not.toBeNull();
    expect(n3?.getAttribute('aria-label')).toBe('Note n3, E1, bar 1 beat 2, half beat, velocity 0.7');
    expect(n3?.getAttribute('data-changed')).toBe('true');

    // Strictly read-only: no inputs, textareas, selects, or forms
    expect(container.querySelectorAll('input, textarea, select, form')).toHaveLength(0);
  });

  it('rubber-band marquee drag sets a notes selection with exact noteIds (and preserves clipId when opened from a clip)', () => {
    const doc = makeUiDoc();
    useSelection.getState().set({ kind: 'clip', clipId: 'clip1' });

    const { container } = render(
      React.createElement(PianoRollPanel, {
        slug: 'demo',
        doc,
        revision: doc.revision,
        changedIds: new Set<string>(),
        api: stubUiApi,
      }),
    );

    const svg = container.querySelector('svg[role="region"]')!;
    expect(svg).not.toBeNull();

    // n1 is at x=0..30 (startBeat 0, pitch 28), n3 is at x=64..94 (startBeat 1, pitch 28),
    // n4 is at x=128..190 (startBeat 2, pitch 31).
    // Drag a marquee covering beats 0..1.6 (x=0..105) across all rows (y=0..200) -> selects n1 and n3 only!
    fireEvent.mouseDown(svg, { clientX: 0, clientY: 0 });
    fireEvent.mouseMove(svg, { clientX: 105, clientY: 200 });
    fireEvent.mouseUp(svg, { clientX: 105, clientY: 200 });

    expect(useSelection.getState().selection).toEqual({
      kind: 'notes',
      patternId: 'pat1',
      noteIds: ['n1', 'n3'],
      clipId: 'clip1',
    });
  });

  it('supports click and shift-click note selection, kit slice names, and aus:playhead event', () => {
    const doc = makeUiDoc();
    const { container } = render(
      React.createElement(PianoRollPanel, {
        slug: 'demo',
        doc,
        revision: doc.revision,
        changedIds: new Set<string>(),
        api: stubUiApi,
      }),
    );

    // Click n1, then shift-click n4
    const n1 = container.querySelector('[data-agent-id="n1"]')!;
    const n4 = container.querySelector('[data-agent-id="n4"]')!;
    fireEvent.click(n1);
    expect(useSelection.getState().selection).toEqual({
      kind: 'notes',
      patternId: 'pat1',
      noteIds: ['n1'],
    });
    fireEvent.click(n4, { shiftKey: true });
    expect(useSelection.getState().selection).toEqual({
      kind: 'notes',
      patternId: 'pat1',
      noteIds: ['n1', 'n4'],
    });

    // Switch to kit pattern pat2 -> shows slice names Kick & Snare on pitch axis and note labels
    const pat2Btn = container.querySelector('[data-agent-id="pattern:pat2"]')!;
    fireEvent.click(pat2Btn);
    expect(screen.getByText('Kick')).toBeTruthy();
    expect(screen.getByText('Snare')).toBeTruthy();
    const n5 = container.querySelector('[data-agent-id="n5"]');
    expect(n5?.getAttribute('aria-label')).toContain('Kick');

    // Dispatch aus:playhead custom event -> renders playhead line
    fireEvent(
      window,
      new CustomEvent('aus:playhead', { detail: { beat: 1.5, sec: 0.75, playing: true } }),
    );
    const playhead = container.querySelector('[data-testid="piano-roll-playhead"]');
    expect(playhead).not.toBeNull();
    expect(Number(playhead?.getAttribute('x1'))).toBeCloseTo(1.5 * 64, 3);
  });
});
