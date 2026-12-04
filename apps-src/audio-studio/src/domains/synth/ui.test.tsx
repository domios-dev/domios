// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelection } from '../../app/selection';
import type { Op, OpsResult, ProjectDoc, UiApi } from '../../shared/contract';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from './core/registry';
import uiModule, { InstrumentPanel } from './ui';

beforeEach(() => {
  useSelection.getState().set(null);
});

afterEach(() => {
  cleanup();
});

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
  const additive = BUILT_IN_ENGINE_MAP.get('additive')!;
  const subtractive = BUILT_IN_ENGINE_MAP.get('subtractive')!;
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 12,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: { ins: 5 },
    samples: [
      {
        id: 'smp3',
        name: 'bell.wav',
        file: 'media/bell.wav',
        sha256: 'abc',
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 1,
        slices: [{ id: 'slc1', name: 'hit', startSec: 0, endSec: 0.5 }],
        tags: [],
      },
    ],
    instruments: [
      {
        id: 'ins4',
        name: 'Glass bell',
        engine: 'additive',
        params: {
          ...defaultParamsForEngine(additive),
          'amp.gain': -8,
          'amp.env': { a: 0.006, d: 3.29, s: 1.0, r: 1.65, curve: 'exp' },
          'filter.cutoff': 4200,
          partials: [
            [1, 1.0, 2.1],
            [2.003, 0.48, 1.3],
            [3.01, 0.21, 0.9],
          ],
        },
        source: { sampleId: 'smp3', analysisId: 'ana1', fitError: 0.003 },
        version: 2,
      },
      {
        id: 'ins5',
        name: 'Sub bass',
        engine: 'subtractive',
        params: defaultParamsForEngine(subtractive),
        version: 1,
      },
    ],
    patterns: [],
    sections: [],
    lanes: [],
    clips: [],

  };
}

describe('Instrument panel UI (happy-dom)', () => {
  it('exports a centre-bottom UiModule panel definition', () => {
    expect(uiModule.panels).toHaveLength(1);
    expect(uiModule.panels[0].id).toBe('instrument');
    expect(uiModule.panels[0].title).toBe('Instrument');
    expect(uiModule.panels[0].region).toBe('centre-bottom');
  });

  it('renders flat hairline sections, no duplicate instrument list, cents for tune, sans/mono Fit, C3-C5 mini piano, collapsed IDs, and zero input fields', async () => {
    const doc = makeDoc();
    const { container } = render(
      <InstrumentPanel slug="demo" doc={doc} revision={doc.revision} changedIds={new Set()} api={stubApi} />,
    );

    // Instrument root carries data-agent-id and human accessible name
    const root = container.querySelector('[data-agent-id="editor:instrument"]');
    expect(root).not.toBeNull();
    expect(root?.getAttribute('aria-label')).toBe('Glass bell (Additive)');
    expect(container.querySelector('[data-agent-id="instrument:ins4"]')).not.toBeNull();

    // No duplicate instrument list inside the Instrument tab (kept in the app sidebar)
    expect(screen.queryByRole('navigation', { name: 'Instruments' })).toBeNull();

    // Header shows "Fit" in sans and "99.7% match" in mono, plus sample name, no raw IDs inline
    const header = container.querySelector('header')!;
    const fitLabel = screen.getByTestId('instrument-fit-label');
    const fitValue = screen.getByTestId('instrument-fit-value');
    expect(fitLabel.textContent).toBe('Fit');
    expect(fitLabel.style.fontFamily).toContain('--ct-font-ui');
    expect(fitLabel.style.fontFamily).not.toContain('--ct-font-mono');
    expect(fitValue.textContent).toBe('99.7% match');
    expect(fitValue.style.fontFamily).toContain('--ct-font-mono');
    expect(header.textContent).toContain('bell.wav');
    expect(header.textContent).not.toContain('ins4');
    expect(header.textContent).not.toContain('ana1');
    expect(header.textContent).not.toContain('smp3');

    // Parameter sections are flat and divided by hairlines (--ct-border), not boxed sub-cards
    const paramSections = screen
      .getByTestId('instrument-param-sections')
      .querySelectorAll('section[data-section-style="flat"]');
    expect(paramSections.length).toBeGreaterThanOrEqual(2);
    for (const sec of Array.from(paramSections) as HTMLElement[]) {
      expect(sec.style.background).toBe('transparent');
      expect(sec.style.borderTop).toContain('--ct-border');
      expect(sec.style.borderRadius).toBe('0px');
    }

    // Param rows use manifest labels ("Gain", "Envelope", "Tune", "Cutoff") and format.ts units
    const gainRow = container.querySelector('[data-agent-id="ins4:amp.gain"]');
    expect(gainRow).not.toBeNull();
    expect(gainRow?.textContent).toContain('Gain');
    expect(gainRow?.textContent).not.toContain('amp.gain');
    expect(gainRow?.textContent).toContain('−8\u00a0dB');

    const tuneRow = container.querySelector('[data-agent-id="ins4:pitch.tune"]');
    expect(tuneRow).not.toBeNull();
    expect(tuneRow?.textContent).toContain('Tune');
    expect(tuneRow?.textContent).toContain('0\u00a0cents');
    expect(tuneRow?.textContent).not.toMatch(/0\s+c$/);

    const envRow = container.querySelector('[data-agent-id="ins4:amp.env"]');
    expect(envRow).not.toBeNull();
    expect(envRow?.textContent).toContain('Envelope');
    expect(envRow?.textContent).toContain('Attack');
    expect(envRow?.textContent).toContain('6\u00a0ms');
    expect(envRow?.textContent).toContain('Decay');
    expect(envRow?.textContent).toContain('3.29\u00a0s');
    expect(envRow?.textContent).toContain('Sustain');
    expect(envRow?.textContent).toContain('1.0');
    expect(envRow?.textContent).toContain('Release');
    expect(envRow?.textContent).toContain('1.65\u00a0s');
    expect(envRow?.textContent).toContain('Curve · Exponential');

    const cutoffRow = container.querySelector('[data-agent-id="ins4:filter.cutoff"]');
    expect(cutoffRow).not.toBeNull();
    expect(cutoffRow?.textContent).toContain('Cutoff');
    expect(cutoffRow?.textContent).not.toContain('filter.cutoff');
    expect(cutoffRow?.textContent).toContain('4.2\u00a0kHz');

    // Selecting another instrument from the sidebar updates the active instrument
    useSelection.getState().set({ kind: 'item', targetId: 'ins5' });
    await waitFor(() => {
      expect(container.querySelector('[data-agent-id="instrument:ins5"]')).not.toBeNull();
    });
    useSelection.getState().set({ kind: 'item', targetId: 'ins4' });
    await waitFor(() => {
      expect(container.querySelector('[data-agent-id="instrument:ins4"]')).not.toBeNull();
    });

    // Envelope sparkline & additive partial bars SVGs preserved
    expect(screen.getAllByRole('img', { name: 'Envelope envelope shape' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: 'Additive partials (3)' })).toBeTruthy();

    // Real mini piano spans C3–C5 (25 keys including black keys)
    expect(screen.getByRole('button', { name: 'Play C3' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play C#3' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play C4' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play A4' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play C5' })).toBeTruthy();

    // Collapsed IDs details holds IDs + fit error with Copy buttons
    const details = container.querySelector('details')!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('ins4');
    expect(details.textContent).toContain('ana1');
    expect(details.textContent).toContain('0.0030');
    expect(screen.getByRole('button', { name: 'Copy Instrument ID' })).toBeTruthy();

    // Strictly read-only: NO input, select, or textarea editing fields
    expect(container.querySelectorAll('input, select, textarea')).toHaveLength(0);
  });

  it('shows variant chips when an instrument has variants, auditions on click and has zero editing controls', async () => {
    const doc = makeDoc();
    const additive = BUILT_IN_ENGINE_MAP.get('additive')!;
    doc.instruments.push(
      {
        id: 'ins6',
        name: 'Glass bell · v1',
        engine: 'additive',
        params: defaultParamsForEngine(additive),
        lineage: { op: 'mutate', parents: ['ins4'], seed: 7, amount: 0.2, generation: 1 },
        version: 1,
      },
      {
        id: 'ins7',
        name: 'Glass bell · evolved',
        engine: 'additive',
        params: defaultParamsForEngine(additive),
        source: { sampleId: 'smp3', sliceId: 'slc1', fitError: 0.041 },
        lineage: { op: 'evolve', parents: ['ins6'], seed: 13, generation: 2 },
        version: 1,
      },
    );

    const postedOps: Op[][] = [];
    const opsApi: UiApi = {
      ...stubApi,
      ops: async (ops: Op[]): Promise<OpsResult> => {
        postedOps.push(ops);
        return {
          revision: doc.revision + 1,
          entryId: 'e_13',
          applied: ops.length,
          dryRun: false,
          diff: { added: ['cmt1'], updated: [], removed: [] },
          summary: 'added comment',
          newIds: { '+0': 'cmt1' },
        };
      },
    };

    const transportEvents: Array<{ cmd: string; instrumentId?: string; pitch?: number }> = [];
    const onTransport = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      transportEvents.push(detail);
      ev.preventDefault();
    };
    window.addEventListener('aus:transport', onTransport);

    const domiosActions: Array<{ name: string; payload: unknown }> = [];
    (window as unknown as { domios?: { action?: (n: string, p: unknown) => void } }).domios = {
      action: (name, payload) => domiosActions.push({ name, payload }),
    };

    try {
      const { container } = render(
        <InstrumentPanel slug="demo" doc={doc} revision={doc.revision} changedIds={new Set()} api={opsApi} />,
      );

      // Variant row is visible with lane-neutral chips showing name, op, generation
      const variantsSection = screen.getByRole('region', { name: 'Variants' });
      expect(variantsSection).toBeTruthy();
      expect(variantsSection.textContent).toContain('Glass bell · v1');
      expect(variantsSection.textContent).toContain('Mutate · Gen 1');
      expect(variantsSection.textContent).toContain('Glass bell · evolved');
      expect(variantsSection.textContent).toContain('Evolve · Gen 2');

      // Clicking a variant chip dispatches aus:transport audition event
      const auditionBtn = screen.getByRole('button', { name: 'Audition Glass bell · v1' });
      fireEvent.click(auditionBtn);
      expect(transportEvents).toEqual([{ cmd: 'audition', instrumentId: 'ins6', pitch: 60 }]);

      // Fallback when shell does not handle instrument audition: calls POST .../instruments/:id/play
      window.removeEventListener('aus:transport', onTransport);
      const fetchSpy = vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(16),
      });
      const origFetch = globalThis.fetch;
      globalThis.fetch = fetchSpy as unknown as typeof fetch;
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Audition Glass bell · evolved' }));
        await waitFor(() => {
          expect(fetchSpy).toHaveBeenCalledWith(
            './api/projects/demo/instruments/ins7/play',
            expect.objectContaining({ method: 'POST' }),
          );
        });
      } finally {
        globalThis.fetch = origFetch;
      }

      expect(screen.queryByRole('button', { name: 'Like Glass bell · v1' })).toBeNull();

      // Strictly zero editing controls
      expect(container.querySelectorAll('input, select, textarea')).toHaveLength(0);
    } finally {
      window.removeEventListener('aus:transport', onTransport);
      delete (window as unknown as { domios?: unknown }).domios;
    }
  });
});
