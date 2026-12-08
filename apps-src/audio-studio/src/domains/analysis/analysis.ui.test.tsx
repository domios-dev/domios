// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSelection } from '../../app/selection';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { analysePcm } from './core/analyse';
import { make220HzFixture } from './test-fixtures';
import analysisUiModule, { AnalysisPanel } from './ui';

function makeDoc(): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 3,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: { smp: 2, ana: 2 },
    samples: [
      {
        id: 'smp1',
        name: 'tone-220hz.wav',
        file: 'media/tone.wav',
        sha256: 'abc123',
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 1,
        slices: [],
        tags: [],
      },
    ],
    instruments: [],
    patterns: [],
    sections: [],
    lanes: [],
    clips: [],

  };
}

describe('Analysis UI panel (happy-dom)', () => {
  const { pcm } = make220HzFixture();
  const analysisJson = analysePcm(pcm, {
    analysisId: 'ana1',
    sampleId: 'smp1',
    name: 'tone-220hz.wav',
  });

  const makeApi = (): UiApi => ({
    url: (p) => `./api/${p}`,
    get: async <T,>() => analysisJson as unknown as T,
    getText: async () => '',
    post: async <T,>() => ({}) as T,
    ops: async () => {
      throw new Error('owner read-only');
    },
  });

  beforeEach(() => {
    useSelection.getState().set(null);
  });

  afterEach(() => {
    cleanup();
  });

  it('exports panel definition for centre-bottom region', () => {
    expect(analysisUiModule.panels).toHaveLength(1);
    expect(analysisUiModule.panels[0].id).toBe('analysis');
    expect(analysisUiModule.panels[0].region).toBe('centre-bottom');
  });

  it('renders accessible summary, partials table, and data-agent-id attributes', async () => {
    const doc = makeDoc();
    render(
      React.createElement(AnalysisPanel, {
        slug: 'demo',
        doc,
        revision: doc.revision,
        changedIds: new Set<string>(),
        api: makeApi(),
      }),
    );

    const section = screen.getByRole('region', { name: 'Analysis' });
    expect(section.getAttribute('data-agent-id')).toBe('editor:analysis');
    expect(section.querySelector('[data-agent-id="smp1"]')).not.toBeNull();

    const sampleTab = screen.getByRole('tab', { name: 'Sample tone-220hz.wav' });
    expect(sampleTab.getAttribute('data-agent-id')).toBe('sample:smp1');

    await waitFor(() => {
      expect(screen.getByLabelText('Spectral summary')).toBeDefined();
    });

    const partialsTable = screen.getByRole('table', { name: 'Partials' });
    expect(partialsTable).toBeDefined();
    expect(partialsTable.textContent).toContain('p1');
    expect(partialsTable.textContent).toContain('p2');
    expect(partialsTable.textContent).toContain('p3');

    // No editing form controls for owner
    expect(document.querySelectorAll('form, input, textarea, select').length).toBe(0);
  });

  it('sets spectrogram_region selection on rectangle drag and full-duration band on frequency-axis drag', async () => {
    const doc = makeDoc();
    render(
      React.createElement(AnalysisPanel, {
        slug: 'demo',
        doc,
        revision: doc.revision,
        changedIds: new Set<string>(),
        api: makeApi(),
      }),
    );

    await waitFor(() => {
      expect(screen.getByLabelText('Spectral summary')).toBeDefined();
    });

    const specEl = screen.getByRole('img', { name: 'Spectrogram of tone-220hz.wav' });
    specEl.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 50,
        width: 400,
        height: 200,
        right: 500,
        bottom: 250,
        x: 100,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect;

    // Drag rectangle from (25% time, 20% from top) to (75% time, 80% from top)
    fireEvent.mouseDown(specEl, { clientX: 200, clientY: 90 });
    fireEvent.mouseMove(specEl, { clientX: 400, clientY: 210 });
    fireEvent.mouseUp(specEl, { clientX: 400, clientY: 210 });

    const rectSel = useSelection.getState().selection;
    expect(rectSel).not.toBeNull();
    expect(rectSel!.kind).toBe('spectrogram_region');
    if (rectSel && rectSel.kind === 'spectrogram_region') {
      expect(rectSel.sampleId).toBe('smp1');
      expect(rectSel.startSec).toBeCloseTo(0.5, 1);
      expect(rectSel.endSec).toBeCloseTo(1.5, 1);
      expect(rectSel.lowHz).toBeGreaterThanOrEqual(20);
      expect(rectSel.highHz).toBeGreaterThan(rectSel.lowHz);
      expect(rectSel.highHz).toBeLessThanOrEqual(24000);
    }

    // Drag on frequency axis => full-duration band selection (startSec=0, endSec=2.0)
    const axisEl = screen.getByRole('slider', { name: 'Frequency axis' });
    axisEl.getBoundingClientRect = () =>
      ({
        left: 50,
        top: 50,
        width: 44,
        height: 200,
        right: 94,
        bottom: 250,
        x: 50,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect;

    fireEvent.mouseDown(axisEl, { clientX: 70, clientY: 70 });
    fireEvent.mouseMove(axisEl, { clientX: 70, clientY: 170 });
    fireEvent.mouseUp(axisEl, { clientX: 70, clientY: 170 });

    const bandSel = useSelection.getState().selection;
    expect(bandSel).not.toBeNull();
    expect(bandSel!.kind).toBe('spectrogram_region');
    if (bandSel && bandSel.kind === 'spectrogram_region') {
      expect(bandSel.sampleId).toBe('smp1');
      expect(bandSel.startSec).toBe(0);
      expect(bandSel.endSec).toBeCloseTo(2.0, 2);
      expect(bandSel.lowHz).toBeGreaterThanOrEqual(20);
      expect(bandSel.highHz).toBeGreaterThan(bandSel.lowHz);
    }
  });
});
