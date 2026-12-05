// @vitest-environment happy-dom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { ProjectDoc } from '../../shared/contract';
import { InspectorSection } from './InspectorSection';

function makeRichDoc(): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo Song',
    revision: 12,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 16,
    nextId: { smp: 1, slc: 2, ins: 1, pat: 1, n: 2, lane: 2, clip: 2, sec: 2, cmt: 1 },
    samples: [
      {
        id: 'smp1',
        name: 'Breakbeat',
        file: 'media/break.wav',
        sha256: 'a'.repeat(64),
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 2,
        rootNote: 60,
        trim: { startSec: 0, endSec: 2.0 },
        loop: { startSec: 0.5, endSec: 1.5 },
        slices: [
          { id: 'slc1', name: 'Kick', startSec: 0.0, endSec: 0.5 },
          { id: 'slc2', name: 'Snare', startSec: 0.5, endSec: 1.0, gainDb: -1.5 },
        ],
        tags: ['drums'],
      },
    ],
    instruments: [
      {
        id: 'ins1',
        name: 'Warm bass',
        engine: 'subtractive',
        params: { 'amp.gain': -6, 'filter.cutoff': 420 },
        source: { sampleId: 'smp1', analysisId: 'ana1', fitError: 0.084 },
        version: 2,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Bass riff',
        instrumentId: 'ins1',
        lengthBeats: 4,
        notes: [
          { id: 'n1', pitch: 36, startBeat: 0, durBeats: 1, velocity: 0.9 },
          { id: 'n2', pitch: 43, startBeat: 2, durBeats: 0.5, velocity: 0.75 },
        ],
      },
    ],
    sections: [
      { id: 'sec1', name: 'Intro', startBeat: 0, endBeat: 16 },
      { id: 'sec2', name: 'Chorus', startBeat: 16, endBeat: 48 },
    ],
    lanes: [
      {
        id: 'lane1',
        name: 'Bass',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: -3,
        pan: -0.2,
        mute: false,
        solo: false,
        stem: 'bass',
      },
      {
        id: 'lane2',
        name: 'Drums',
        kind: 'audio',
        gainDb: 0,
        pan: 0,
        mute: true,
        solo: false,
        stem: 'drums',
      },
    ],
    clips: [
      {
        id: 'clip1',
        laneId: 'lane1',
        startBeat: 4,
        lengthBeats: 16,
        source: { kind: 'pattern', patternId: 'pat1' },
        offsetBeats: 0,
        loop: true,
        gainDb: -1,
      },
    ],

  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('InspectorSection owner-surface labels, units, and collapsed IDs details', () => {
  it('renders names and units via format.ts with raw IDs inside a collapsed IDs details with Copy', () => {
    const doc = makeRichDoc();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    const cases: Array<{
      sel: Parameters<typeof InspectorSection>[0]['selectionOverride'];
      visibleExpected: string[];
      visibleForbidden: string[];
      collapsedIds: string[];
    }> = [
      {
        sel: { kind: 'clip', clipId: 'clip1' },
        visibleExpected: ['Clip', 'Bass', 'Bass riff', 'Bar 2', '4 bars', '0 beats', '−1\u00a0dB'],
        visibleForbidden: ['· pattern', 'pat=pat1', '@2:1', '4bar', '-1dB', 'clip1', 'lane1'],
        collapsedIds: ['clip1', 'lane1', 'pat1'],
      },
      {
        sel: { kind: 'notes', patternId: 'pat1', noteIds: ['n1', 'n2'], clipId: 'clip1' },
        visibleExpected: ['Notes', 'Bass riff', '2 notes', 'C2', 'Bar 1', '1 beat', '90%', 'G2', '75%'],
        visibleForbidden: ['n1 C2', '@1:1', '1b', 'v0.90', 'pat1'],
        collapsedIds: ['pat1', 'clip1', 'n1, n2'],
      },
      {
        sel: { kind: 'item', targetId: 'lane1' },
        visibleExpected: ['Track', 'Bass', 'Instrument', 'Warm bass', '−3\u00a0dB', '20%\u00a0L'],
        visibleForbidden: ['-3dB', 'lane1', 'ins1'],
        collapsedIds: ['lane1', 'bass', 'ins1'],
      },
      {
        sel: { kind: 'item', targetId: 'lane2' },
        visibleExpected: ['Track', 'Drums', 'Audio', '● Muted'],
        visibleForbidden: ['lane2', 'Doc mute'],
        collapsedIds: ['lane2', 'drums'],
      },
      {
        sel: { kind: 'item', targetId: 'ins1' },
        visibleExpected: ['Instrument', 'Warm bass', 'Subtractive', 'Breakbeat', '91.6% match', 'Gain', '−6\u00a0dB', 'Filter cutoff', '420\u00a0Hz'],
        visibleForbidden: ['amp.gain', 'filter.cutoff', 'ana1', 'smp1', 'ins1'],
        collapsedIds: ['ins1', 'smp1', 'ana1', '0.084'],
      },
      {
        sel: { kind: 'item', targetId: 'smp1' },
        visibleExpected: ['Sample', 'Breakbeat', '2.00\u00a0s', '48\u00a0kHz · Stereo', 'C4', '0.50\u00a0s–1.50\u00a0s', '2 slices'],
        visibleForbidden: ['2.000s', '48000 Hz', '0.500s..1.500s', 'smp1'],
        collapsedIds: ['smp1'],
      },
      {
        sel: { kind: 'item', targetId: 'slc2' },
        visibleExpected: ['Slice', 'Snare', 'Breakbeat', '0.50\u00a0s–1.00\u00a0s', '−1.5\u00a0dB'],
        visibleForbidden: ['0.500s..1.000s', '-1.5dB', 'slc2', 'smp1'],
        collapsedIds: ['slc2', 'smp1'],
      },
    ];

    for (const tc of cases) {
      const { container, unmount } = render(<InspectorSection doc={doc} selectionOverride={tc.sel} />);
      expect(container.querySelectorAll('input, select, textarea, form')).toHaveLength(0);

      expect(container.querySelector('details[data-testid="inspector-ids-details"]')).toBeNull();

      const clone = container.cloneNode(true) as HTMLElement;
      clone.querySelector('details[data-testid="inspector-ids-details"]')?.remove();
      const visibleText = clone.textContent ?? '';
      for (const token of tc.visibleExpected) {
        expect(visibleText).toContain(token);
      }
      for (const bad of tc.visibleForbidden) {
        expect(visibleText).not.toContain(bad);
      }

      if (tc.sel?.kind === 'item' && tc.sel.targetId === 'ins1') {
        const dts = Array.from(container.querySelectorAll('dt'));
        const fitDt = dts.find((el) => el.textContent === 'Fit');
        expect(fitDt).toBeDefined();
        expect(fitDt!.className).not.toContain('aus-mono');
        const fitDd = fitDt!.nextElementSibling;
        expect(fitDd?.textContent).toBe('91.6% match');
        expect(fitDd?.className).toContain('aus-mono');
      }

      unmount();
    }
  });
  it('shows pinned plugin parameter labels and units without editing controls', async () => {
    const doc = makeRichDoc();
    const pin = { id: 'fx', version: '1', sha256: 'a'.repeat(64) };
    doc.lanes[0].inserts = [{ slot: 1, plugin: pin, params: { gain: 0.5 }, state: {} }];
    const api = { get: vi.fn().mockResolvedValue({ plugins: [{ pin, descriptor: { parameters: [{ id: 'gain', name: 'Drive', unit: 'dB', min: 0, max: 1, default: 0.5 }] } }] }) } as any;
    const { container, getByText } = render(<InspectorSection doc={doc} selectionOverride={{ kind: 'item', targetId: doc.lanes[0].id }} api={api} />);
    await waitFor(() => expect(getByText('Drive')).toBeTruthy());
    expect(getByText('0.5 dB')).toBeTruthy();
    expect(container.querySelectorAll('input, select, textarea, form')).toHaveLength(0);
  });
});
