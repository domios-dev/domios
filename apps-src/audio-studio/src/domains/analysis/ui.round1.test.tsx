// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSelection } from '../../app/selection';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { analysePcm } from './core/analyse';
import { drawSpectrogramRgba, freqToY, SPEC_MIN_HZ } from './core/draw-spectrogram';
import { computeStft, downmixToMono } from './core/stft';
import { make220HzFixture } from './test-fixtures';
import { AnalysisPanel, formatEnvelopeSummaryParts, remapSpectrogramToLightRgba } from './ui';

function makeDoc(): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 4,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: {},
    samples: [
      {
        id: 'smp1',
        name: 'Warm bell tone',
        file: 'media/bell.wav',
        sha256: 'abc123',
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 1,
        slices: [],
        tags: [],
      },
    ],
    instruments: [
      {
        id: 'ins1',
        name: 'Fitted bell',
        engine: 'additive',
        params: {},
        source: { sampleId: 'smp1', analysisId: 'ana1' },
        version: 1,
      },
    ],
    patterns: [],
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
    ],
    clips: [],

  };
}

beforeEach(() => {
  useSelection.getState().set(null);
});

afterEach(() => {
  document.documentElement.removeAttribute('data-ct-theme');
  cleanup();
});

describe('AnalysisPanel (visual review round 1 items 2, 6, 14, 16)', () => {
  const { pcm } = make220HzFixture();
  const analysisJson = analysePcm(pcm, {
    analysisId: 'ana1',
    sampleId: 'smp1',
    name: 'Warm bell tone',
  });

  const makeApi = (): UiApi => ({
    url: (p) => `./api/${p}`,
    get: async <T,>(path: string) => {
      if (path.includes('/peaks')) {
        return { peaks: [[-0.5, 0.5], [-0.25, 0.25]] } as unknown as T;
      }
      return analysisJson as unknown as T;
    },
    getText: async () => '',
    post: async <T,>() => ({}) as T,
    ops: async () => {
      throw new Error('owner read-only');
    },
  });

  it('renders readout row (fundamental note + Hz, partials, LUFS, peak), single y labels, >=11px non-italic time labels, and token canvases in lane hue', async () => {
    const doc = makeDoc();
    render(
      <AnalysisPanel slug="demo" doc={doc} revision={4} changedIds={new Set()} api={makeApi()} />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('readout-fundamental').textContent).toContain('Hz');
    });

    // Readout row via format.ts: no doubled units, true minus, sans labels, mono values
    const readout = screen.getByTestId('analysis-readout');
    const readoutText = readout.textContent ?? '';
    expect(readoutText).not.toMatch(/Partials\s+\d+\s+partial/i);
    expect(readoutText).not.toMatch(/LUFS\s+.*LUFS/);
    expect(readoutText).toContain('Loudness');
    expect(readoutText).toContain('Peak');
    expect(readoutText).not.toMatch(/-\d/);

    const fundamentalEl = screen.getByTestId('readout-fundamental');
    expect(fundamentalEl.textContent ?? '').toMatch(/A3 · 220(\.\d)?\s+Hz/);
    expect(fundamentalEl.style.fontFamily).toContain('--ct-font-mono');

    const partialsEl = screen.getByTestId('readout-partials');
    expect(partialsEl.textContent ?? '').toMatch(/^\d+\s+partials?$/);
    expect(partialsEl.style.fontFamily).toContain('--ct-font-mono');

    const lufsEl = screen.getByTestId('readout-lufs');
    expect(lufsEl.textContent ?? '').toMatch(/^−\d+(\.\d)?\s+LUFS$/);
    expect(lufsEl.style.fontFamily).toContain('--ct-font-mono');

    const peakEl = screen.getByTestId('readout-peak');
    expect(peakEl.textContent ?? '').toMatch(/^−\d+(\.\d)?\s+dB$/);
    expect(peakEl.style.fontFamily).toContain('--ct-font-mono');

    const loudnessLabel = screen.getByText('Loudness');
    expect(loudnessLabel.style.fontFamily).toContain('--ct-font-ui');
    expect(loudnessLabel.style.fontFamily).not.toContain('--ct-font-mono');

    // Item 14: Single y-axis (spectrogram image crops the baked-in left bitmap ticks)
    const freqAxis = screen.getByTestId('analysis-freq-axis');
    expect(freqAxis.querySelectorAll('[data-freq-tick]').length).toBeGreaterThan(0);
    const specImg = screen.getByAltText('Spectrogram image for Warm bell tone') as HTMLImageElement;
    expect(specImg.style.marginLeft).toBe('-1.6%');
    expect(specImg.style.opacity).toBe('1');

    // Item 14: Time labels >= 11px and not italic
    const timeAxis = screen.getByTestId('analysis-time-axis');
    const timeTicks = Array.from(timeAxis.querySelectorAll('[data-time-tick]')) as HTMLElement[];
    expect(timeTicks.length).toBeGreaterThanOrEqual(2);
    for (const tick of timeTicks) {
      expect(parseFloat(tick.style.fontSize)).toBeGreaterThanOrEqual(11);
      expect(tick.style.fontStyle).toBe('normal');
      expect(tick.textContent).toMatch(/s$/);
    }

    // Items 2 & 6: Token canvases (waveform in lane hue on --ct-bg, spectrogram frame on --ct-bg)
    const specFrame = screen.getByTestId('analysis-spectrogram-frame');
    expect(specFrame.style.background).toBe('var(--ct-bg)');
    expect(specFrame.getAttribute('data-spectrogram-theme')).toBe('dark');

    const waveCanvas = screen.getByTestId('analysis-waveform-canvas') as HTMLCanvasElement;
    expect(waveCanvas.style.backgroundColor).toBe('var(--ct-bg)');
    expect(waveCanvas.getAttribute('data-lane-hue')).toBe('0');
    expect(waveCanvas.getAttribute('data-wave-color')).toBe('var(--aus-hue-0)');
  });

  it('uses a light-anchored sequential spectrogram in Light theme while keeping Dark unchanged', async () => {
    const mono = downmixToMono(pcm);
    const stft = computeStft(mono, pcm.sampleRate);
    const width = 320;
    const height = 160;
    const darkRgba = drawSpectrogramRgba(stft, { width, height, showTicks: false });

    const bgRgb: [number, number, number] = [244, 246, 250];
    const accentRgb: [number, number, number] = [37, 99, 235];
    const lightRgba = remapSpectrogramToLightRgba(darkRgba, bgRgb, accentRgb);

    // Zero-energy floor pixel maps to exact --ct-bg (light-anchored, never black)
    const floorPixel = remapSpectrogramToLightRgba(
      { width: 1, height: 1, data: new Uint8ClampedArray([8, 7, 20, 255]) },
      bgRgb,
      accentRgb,
    );
    expect(Array.from(floorPixel.data)).toEqual([bgRgb[0], bgRgb[1], bgRgb[2], 255]);

    // Top row (~Nyquist, low energy noise floor) stays bright and light-anchored, far lighter than Dark
    let darkTopLum = 0;
    let lightTopLum = 0;
    for (let x = 0; x < width; x++) {
      const off = x * 4;
      darkTopLum += 0.299 * darkRgba.data[off] + 0.587 * darkRgba.data[off + 1] + 0.114 * darkRgba.data[off + 2];
      lightTopLum += 0.299 * lightRgba.data[off] + 0.587 * lightRgba.data[off + 1] + 0.114 * lightRgba.data[off + 2];
    }
    expect(lightTopLum / width).toBeGreaterThan(190);
    expect(darkTopLum / width).toBeLessThan(80);

    // Highest-contrast (darkest) row aligns with the 220 Hz fundamental (±1 px)
    let darkestRow = -1;
    let minLum = Infinity;
    for (let y = 0; y < height; y++) {
      let rowLum = 0;
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        rowLum += 0.299 * lightRgba.data[off] + 0.587 * lightRgba.data[off + 1] + 0.114 * lightRgba.data[off + 2];
      }
      if (rowLum < minLum) {
        minLum = rowLum;
        darkestRow = y;
      }
    }
    const expectedRow = Math.round(freqToY(220, height, SPEC_MIN_HZ, pcm.sampleRate / 2));
    expect(Math.abs(darkestRow - expectedRow)).toBeLessThanOrEqual(1);
    expect(minLum / width).toBeLessThan(150);

    // In Light DOM theme, the frame switches to light mode and hides the dark Inferno <img>
    document.documentElement.setAttribute('data-ct-theme', 'light');
    const doc = makeDoc();
    render(
      <AnalysisPanel slug="demo" doc={doc} revision={4} changedIds={new Set()} api={makeApi()} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('analysis-spectrogram-frame').getAttribute('data-spectrogram-theme')).toBe('light');
    });
    const specImg = screen.getByAltText('Spectrogram image for Warm bell tone') as HTMLImageElement;
    expect(specImg.style.opacity).toBe('0');
  });

  it('shows Noise ratio without noise color and Envelope on one non-wrapping line with mono values', async () => {
    const customAnalysis = {
      ...analysisJson,
      noise: { ...analysisJson.noise, ratio: 0, color: 'white' as const },
      envelope: { ...analysisJson.envelope, attackMs: 4, decay20dBMs: 948 },
    };
    const customApi: UiApi = {
      url: (p) => `./api/${p}`,
      get: async <T,>(path: string) => {
        if (path.includes('/peaks')) {
          return { peaks: [[-0.5, 0.5]] } as unknown as T;
        }
        return customAnalysis as unknown as T;
      },
      getText: async () => '',
      post: async <T,>() => ({}) as T,
      ops: async () => {
        throw new Error('owner read-only');
      },
    };

    render(
      <AnalysisPanel slug="demo" doc={makeDoc()} revision={4} changedIds={new Set()} api={customApi} />,
    );

    const noiseDd = await screen.findByTestId('summary-noise-ratio');
    expect(noiseDd.textContent?.trim()).toBe('0.00');
    expect(noiseDd.textContent).not.toContain('white');
    expect(noiseDd.textContent).not.toContain('(');

    const envDd = screen.getByTestId('summary-envelope');
    expect(envDd.textContent?.replace(/\u00a0/g, ' ').trim()).toBe('4 ms attack · 948 ms decay');
    expect(envDd.style.whiteSpace).toBe('nowrap');

    const atkSpan = screen.getByTestId('summary-envelope-attack');
    const decSpan = screen.getByTestId('summary-envelope-decay');
    expect(atkSpan.style.fontFamily).toContain('--ct-font-mono');
    expect(decSpan.style.fontFamily).toContain('--ct-font-mono');

    // Long envelope durations shorten labels to stay compact on one line
    const longParts = formatEnvelopeSummaryParts(12500, 14500);
    expect(longParts.attackLabel).toBe('atk');
    expect(longParts.decayLabel).toBe('dec');
  });
});
