// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { ArrangerPanel } from '../../domains/arrange/ui';
import { SamplePanel, useLibraryView } from '../../domains/library/ui';
import { PianoRollPanel } from '../../domains/sequencer/ui';
import { useSelection } from '../selection';
import { InspectorSection } from './InspectorSection';
import { useListeningStore } from './listening-store';
import type { TransportCommand } from './transport-state';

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
        mute: false,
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
      {
        id: 'clip2',
        laneId: 'lane2',
        startBeat: 0,
        lengthBeats: 32,
        source: { kind: 'sample', sampleId: 'smp1', sliceId: 'slc1' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
    ],

  };
}

function makeStubApi(opsSpy = vi.fn()): UiApi {
  return {
    url: (p) => `./api/${p}`,
    get: vi.fn(async (p: string) => {
      if (p.includes('/peaks')) return { peaks: [[-0.5, 0.5], [-0.2, 0.2]] };
      if (p.includes('/transients')) return { onsets: [0, 0.5] };
      return {};
    }) as UiApi['get'],
    getText: vi.fn(async () => '@aus-arr 1\n@project demo rev 12 bpm 120 sig 4/4 bars 16 sr 48000'),
    post: vi.fn(async () => ({})) as UiApi['post'],
    ops: opsSpy,
  };
}

beforeEach(() => {
  useSelection.getState().set(null);
  useLibraryView.getState().selectSample(null);
  useListeningStore.getState().sync({
    revision: 12,
    monitor: { solo: [], mute: [] },
    ab: { enabled: false, active: 'A', revA: null, revB: null },
    loop: null,
    focusedLaneId: 'lane1',
    renderingStems: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.domios;
});

describe('View gestures (arranger, piano roll, sample waveform)', () => {
  it('arranger: ruler click seeks, ruler drag selects, section click seeks, section double-click loops, Ctrl+wheel zooms, loop range shades ruler, S/M creates zero ops', () => {
    const doc = makeRichDoc();
    const opsSpy = vi.fn();
    const api = makeStubApi(opsSpy);
    const cmds: TransportCommand[] = [];
    const onCmd = (ev: Event) => cmds.push((ev as CustomEvent<TransportCommand>).detail);
    window.addEventListener('aus:transport', onCmd);

    render(<ArrangerPanel slug="demo" doc={doc} revision={12} changedIds={new Set()} api={api} />);

    // 1. Bar ruler click (no drag) -> seek
    // Fallback width = 16 bars * 80px = 1280px; x = 320 -> beat 16 (bar 5:1)
    const ruler = screen.getByTestId('bar-ruler');
    fireEvent.mouseDown(ruler, { button: 0, clientX: 320 });
    fireEvent.mouseUp(window, { clientX: 320 });
    expect(cmds).toContainEqual({ cmd: 'seek', beat: 16 });
    expect(useSelection.getState().selection).toBeNull();

    // 2. Bar ruler drag -> selects time_range
    cmds.length = 0;
    fireEvent.mouseDown(ruler, { button: 0, clientX: 320 });
    fireEvent.mouseMove(window, { clientX: 640 });
    fireEvent.mouseUp(window, { clientX: 640 });
    expect(useSelection.getState().selection).toMatchObject({
      kind: 'time_range',
      startBeat: 16,
      endBeat: 32,
    });
    expect(cmds.filter((c) => c.cmd === 'seek')).toHaveLength(0);

    // 3. Section click seeks; double-click loops
    cmds.length = 0;
    const chorusBtn = screen.getByRole('button', { name: /Section Chorus/ });
    fireEvent.click(chorusBtn);
    expect(cmds).toContainEqual({ cmd: 'seek', beat: 16 });
    fireEvent.doubleClick(chorusBtn);
    expect(cmds).toContainEqual({ cmd: 'loop', range: { startBeat: 16, endBeat: 48 } });

    // 4. Loop range shaded on bar ruler when aus:playhead carries loop.on = true
    fireEvent(
      window,
      new CustomEvent('aus:playhead', {
        detail: { beat: 16, sec: 8, playing: true, loop: { startBeat: 16, endBeat: 32, on: true }, source: 'project' },
      }),
    );
    const loopShade = screen.getByTestId('arranger-loop-range');
    expect(loopShade.style.left).toBe('25%');
    expect(loopShade.style.width).toBe('25%');

    // 5. Ctrl+wheel zooms arranger horizontally
    const scrollEl = screen.getByTestId('arranger-scroll');
    const zoomBefore = Number(scrollEl.getAttribute('data-zoom'));
    const wheelEvt = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
    Object.defineProperty(wheelEvt, 'ctrlKey', { value: true });
    fireEvent(scrollEl, wheelEvt);
    expect(Number(scrollEl.getAttribute('data-zoom'))).toBeGreaterThan(zoomBefore);

    // 6. Monitor S / M buttons dispatch local transport commands and NEVER call api.ops
    cmds.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Solo Bass' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mute Drums' }));
    expect(cmds).toContainEqual({ cmd: 'monitor-solo', laneId: 'lane1' });
    expect(cmds).toContainEqual({ cmd: 'monitor-mute', laneId: 'lane2' });
    expect(opsSpy).not.toHaveBeenCalled();

    window.removeEventListener('aus:transport', onCmd);
  });

  it('piano roll: ruler click seeks pattern-relatively (clip-offset aware) and shades loop range', () => {
    const doc = makeRichDoc();
    // Open via clip1 (starts at beat 4)
    useSelection.getState().set({ kind: 'clip', clipId: 'clip1' });

    const cmds: TransportCommand[] = [];
    const onCmd = (ev: Event) => cmds.push((ev as CustomEvent<TransportCommand>).detail);
    window.addEventListener('aus:transport', onCmd);

    render(<PianoRollPanel slug="demo" doc={doc} revision={12} changedIds={new Set()} api={makeStubApi()} />);

    // pat1 has lengthBeats = 4, gridWidth = 4 * 64 = 256px.
    // Click at x = 128px -> localBeat = 2 -> clip1.startBeat (4) + 2 = 6.
    const ruler = screen.getByTestId('piano-roll-ruler');
    fireEvent.click(ruler, { clientX: 128 });
    expect(cmds).toContainEqual({ cmd: 'seek', beat: 6 });

    // Loop range 4..6 maps onto pattern beats 0..2 (left 0px, width 128px)
    fireEvent(
      window,
      new CustomEvent('aus:playhead', {
        detail: { beat: 5, sec: 2.5, playing: true, loop: { startBeat: 4, endBeat: 6, on: true }, source: 'project' },
      }),
    );
    const loopShade = screen.getByTestId('piano-roll-loop-range');
    expect(loopShade.style.left).toBe('0px');
    expect(loopShade.style.width).toBe('128px');

    window.removeEventListener('aus:transport', onCmd);
  });

  it('sample editor: waveform click auditions position, slice click auditions slice, Loop region loops, Ctrl+wheel zooms', () => {
    const doc = makeRichDoc();
    const cmds: TransportCommand[] = [];
    const onCmd = (ev: Event) => cmds.push((ev as CustomEvent<TransportCommand>).detail);
    window.addEventListener('aus:transport', onCmd);

    const { container } = render(
      <SamplePanel slug="demo" doc={doc} revision={12} changedIds={new Set()} api={makeStubApi()} />,
    );

    // 1. Waveform click auditions from clicked position (fallback width = 900px, dur = 2s; x = 450 -> 1.0s)
    const viewport = screen.getByTestId('waveform-viewport');
    fireEvent.pointerDown(viewport, { clientX: 450 });
    fireEvent.pointerUp(viewport, { clientX: 450 });
    expect(cmds).toContainEqual(
      expect.objectContaining({ cmd: 'audition', sampleId: 'smp1', startSec: 1, loop: false }),
    );

    // 2. Slice click auditions the slice
    cmds.length = 0;
    const slc2 = container.querySelector('[data-agent-id="slc2"]')!;
    fireEvent.click(slc2);
    expect(cmds).toContainEqual({
      cmd: 'audition',
      sampleId: 'smp1',
      sliceId: 'slc2',
      startSec: 0.5,
      endSec: 1.0,
      loop: false,
    });

    // 3. Loop region button auditions sample.loop with loop: true
    cmds.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Loop region' }));
    expect(cmds).toContainEqual({
      cmd: 'audition',
      sampleId: 'smp1',
      startSec: 0.5,
      endSec: 1.5,
      loop: true,
    });

    // 4. Ctrl+wheel zooms waveform
    expect(Number(viewport.getAttribute('data-zoom'))).toBe(1);
    const waveWheel = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
    Object.defineProperty(waveWheel, 'ctrlKey', { value: true });
    fireEvent(viewport, waveWheel);
    expect(Number(viewport.getAttribute('data-zoom'))).toBeGreaterThan(1);

    window.removeEventListener('aus:transport', onCmd);
  });
});

describe('Read-only Inspector and Reaction tags + listening payload', () => {
  it('renders owner-surface names and units via format.ts without raw IDs or an IDs disclosure', () => {
    const doc = makeRichDoc();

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
      // Zero inputs/selects/textareas/forms!
      expect(container.querySelectorAll('input, select, textarea, form')).toHaveLength(0);

      // The inspector presents names and units without an IDs disclosure or raw identifiers.
      expect(container.querySelector('details[data-testid="inspector-ids-details"]')).toBeNull();
      const visibleText = container.textContent ?? '';
      for (const token of tc.visibleExpected) expect(visibleText).toContain(token);
      for (const bad of tc.visibleForbidden) expect(visibleText).not.toContain(bad);
      for (const raw of tc.collapsedIds.flatMap(value => value.split(', '))) {
        if (/^(?:clip|lane|pat|n|ins|smp|slc|ana)\d+$/.test(raw)) expect(visibleText).not.toContain(raw);
      }

      unmount();
    }
  });


});
