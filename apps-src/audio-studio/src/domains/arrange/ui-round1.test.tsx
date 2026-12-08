// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { useSelection } from '../../app/selection';
import { useListeningStore } from '../../app/transport/listening-store';
import {
  ArrangerPanel,
  clearClipPeaksCache,
  getArrangerDefaultHeightPx,
} from './ui';
import { createFixtureDoc } from './test-helpers';
import { readFileSync } from 'node:fs';

function makeApi(overrides: Partial<UiApi> = {}): UiApi {
  return {
    url: (p) => `./api/${p}`,
    get: vi.fn(async (p: string) => {
      if (p.includes('/peaks')) {
        return {
          sampleId: 'smp3',
          px: 120,
          durationSec: 4,
          sampleRate: 48000,
          channels: 2,
          peaks: [
            [-0.8, 0.8],
            [-0.3, 0.3],
            [-0.6, 0.6],
            [-0.1, 0.1],
          ],
        };
      }
      return {};
    }) as UiApi['get'],
    getText: vi.fn(async () => '@aus-arr 1\n@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000'),
    post: vi.fn(async () => ({})) as UiApi['post'],
    ops: vi.fn(async () => ({
      revision: 43,
      entryId: 'e43_a1b2c3',
      applied: 1,
      dryRun: false,
      diff: { added: ['cmt2'], updated: [], removed: [] },
      summary: 'added comment',
      newIds: { '+0': 'cmt2' },
    })),
    ...overrides,
  };
}

describe('Round 1 review — R2 Arranger & Comments', () => {
  beforeEach(() => {
    clearClipPeaksCache();
    useSelection.getState().set(null);
    useListeningStore.getState().sync({
      revision: 42,
      monitor: { solo: [], mute: [] },
      ab: { enabled: false, active: 'A', revA: null, revB: null },
      loop: null,
      focusedLaneId: null,
      renderingStems: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete window.domios;
  });

  it('item 2: clips use fixed lane hues (18% fill, 1px border, selected fill) with mini note bars and cached waveform previews', async () => {
    const doc = createFixtureDoc({
      clips: [
        {
          id: 'clip1',
          laneId: 'lane1',
          startBeat: 0,
          lengthBeats: 16,
          source: { kind: 'pattern', patternId: 'pat1' },
          offsetBeats: 0,
          loop: true,
          gainDb: 0,
        },
        {
          id: 'clip2',
          laneId: 'lane2',
          startBeat: 0,
          lengthBeats: 16,
          source: { kind: 'sample', sampleId: 'smp3' },
          offsetBeats: 0,
          loop: true,
          gainDb: 0,
        },
        {
          id: 'clip3',
          laneId: 'lane2',
          startBeat: 16,
          lengthBeats: 16,
          source: { kind: 'sample', sampleId: 'smp3', sliceId: 'slc1' },
          offsetBeats: 0,
          loop: false,
          gainDb: 0,
        },
      ],
    });
    const api = makeApi();

    const { container, unmount } = render(
      <ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={api} />,
    );

    // Lane hue swatches match lane order (lane1 -> hue 0, lane2 -> hue 1)
    expect(screen.getByTestId('lane-hue-swatch-lane1').style.backgroundColor).toBe('var(--aus-hue-0)');
    expect(screen.getByTestId('lane-hue-swatch-lane2').style.backgroundColor).toBe('var(--aus-hue-1)');

    // Unselected clips use 18% hue fill and 1px hairline border
    const clip1 = container.querySelector('[data-agent-id="clip:clip1"]') as HTMLElement;
    const clip2 = container.querySelector('[data-agent-id="clip:clip2"]') as HTMLElement;
    expect(clip1.style.backgroundColor).toBe('var(--aus-hue-0-fill)');
    expect(clip1.style.borderColor).toBe('var(--aus-grid-hairline)');
    expect(clip2.style.backgroundColor).toBe('var(--aus-hue-1-fill)');
    expect(clip2.style.borderColor).toBe('var(--aus-grid-hairline)');

    // Selecting clip1 switches to selected fill, accent border, and 2px accent ring with 2px --ct-bg gap
    fireEvent.click(clip1);
    expect(clip1.style.backgroundColor).toBe('var(--aus-hue-0-fill-selected)');
    expect(clip1.style.borderColor).toBe('var(--ct-accent)');
    expect(clip1.style.outlineWidth).toBe('2px');
    expect(clip1.style.outlineStyle).toBe('solid');
    expect(clip1.style.outlineColor).toBe('var(--aus-selection-ring)');
    expect(clip1.style.outlineOffset).toBe('2px');
    expect(clip1.style.boxShadow).toBe('0 0 0 2px var(--aus-selection-gap)');
    expect(clip2.style.backgroundColor).toBe('var(--aus-hue-1-fill)');
    expect(clip2.style.outlineWidth).toBe('');
    expect(clip2.style.boxShadow).toBe('');

    // Pattern clip renders mini note bars scaled to the pattern pitch range (pat1 has 4 notes, looped 2x over 16 beats = 8 rects)
    const notesSvg = clip1.querySelector('[data-testid="clip-notes-preview"]') as SVGSVGElement;
    expect(notesSvg).not.toBeNull();
    const rects = Array.from(notesSvg.querySelectorAll('rect'));
    expect(rects).toHaveLength(8);
    expect(rects[0].getAttribute('fill')).toBe('var(--aus-hue-0)');
    // Pitch 33 (highest in pat1) has smaller y than pitch 28 (lowest in pat1)
    const lowPitchY = Number(rects[0].getAttribute('y'));
    const highPitchY = Number(rects[3].getAttribute('y'));
    expect(highPitchY).toBeLessThan(lowPitchY);

    // Audio clips fetch peaks once per sample (cached across clip2 and clip3) and draw waveform in lane hue
    await waitFor(() => {
      const waveSvgs = container.querySelectorAll('[data-testid="clip-waveform-preview"]');
      expect(waveSvgs.length).toBe(2);
    });
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith('projects/demo/samples/smp3/peaks?px=120');

    const wavePath = clip2.querySelector('[data-testid="clip-waveform-preview"] path') as SVGPathElement;
    expect(wavePath.getAttribute('fill')).toBe('var(--aus-hue-1)');

    // Remounting with same sample reuses cache with zero extra requests
    unmount();
    const { container: c2 } = render(
      <ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={api} />,
    );
    expect(c2.querySelectorAll('[data-testid="clip-waveform-preview"]').length).toBe(2);
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('items 4, 10, 15, 19: sticky headers, neutral loop band with accent edges, default height + empty lane, warn solo / equal-weight mute / shared focus ring', () => {
    const doc = createFixtureDoc({
      lanes: [
        {
          id: 'lane1',
          name: 'Lead bell',
          kind: 'instrument',
          instrumentId: 'ins2',
          gainDb: -2,
          pan: 0,
          mute: true,
          solo: false,
          stem: 'lead-bell',
        },
        {
          id: 'lane2',
          name: 'Drums',
          kind: 'audio',
          gainDb: -4,
          pan: 0,
          mute: false,
          solo: false,
          stem: 'drums',
        },
      ],
    });

    useListeningStore.getState().sync({
      revision: 42,
      monitor: { solo: ['lane1'], mute: ['lane2'] },
      ab: { enabled: false, active: 'A', revA: null, revB: null },
      loop: null,
      focusedLaneId: 'lane1',
      renderingStems: false,
    });

    const { container } = render(
      <ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={makeApi()} />,
    );

    // Item 4: sticky left column headers with opaque background
    const secHeader = screen.getByTestId('sections-sticky-header');
    const barHeader = screen.getByTestId('bars-sticky-header');
    const lane1Header = screen.getByTestId('lane-header-lane1');
    for (const el of [secHeader, barHeader, lane1Header]) {
      expect(el.className).toContain('sticky');
      expect(el.className).toContain('left-0');
      expect(el.className).toContain('z-50');
      expect(el.className).toContain('isolate');
      expect(el.style.backgroundColor).toBe('var(--ct-bg)');
    }

    // Item 5: owner-surface labels in lane header ("Muted in mix", true-minus "−2 dB")
    expect(lane1Header.textContent).toContain('● Muted');
    expect(lane1Header.textContent).toContain('−2\u00a0dB');

    // Item 19: solo active uses --ct-warn, mute active uses --ct-err with matching weight, lane name uses shared focus ring
    const soloBtn = screen.getByRole('button', { name: 'Solo Lead bell' });
    const muteBtn = screen.getByRole('button', { name: 'Mute Drums' });
    expect(soloBtn.getAttribute('aria-pressed')).toBe('true');
    expect(soloBtn.style.borderColor).toBe('var(--ct-warn)');
    expect(soloBtn.style.color).toBe('var(--ct-warn)');
    expect(soloBtn.className).toContain('bg-[color-mix(in_srgb,var(--ct-warn)_22%,transparent)]');

    expect(muteBtn.getAttribute('aria-pressed')).toBe('true');
    expect(muteBtn.style.borderColor).toBe('var(--ct-err)');
    expect(muteBtn.style.color).toBe('var(--ct-err)');
    expect(muteBtn.className).toContain('bg-[color-mix(in_srgb,var(--ct-err)_22%,transparent)]');
    // Matching weight: identical sizing/border/typography/mix-ratio structure (only token differs)
    expect(soloBtn.className.replace('--ct-warn', '--TOKEN')).toBe(
      muteBtn.className.replace('--ct-err', '--TOKEN'),
    );

    const laneNameBtn = screen.getByRole('button', { name: 'Select track Lead bell' });
    expect(laneNameBtn.className).toContain('aus-focus-ring');
    expect(laneNameBtn.className).toContain('focus-visible:outline-[var(--ct-accent)]');

    // Item 10: loop band uses --aus-loop-band with 1px --aus-loop-edge edges
    fireEvent(
      window,
      new CustomEvent('aus:playhead', {
        detail: {
          beat: 8,
          sec: 4,
          playing: false,
          loop: { startBeat: 4, endBeat: 16, on: true },
          source: 'project',
        },
      }),
    );
    const rulerLoop = screen.getByTestId('arranger-loop-range');
    const laneLoop = screen.getByTestId('lane-loop-range-lane1');
    for (const el of [rulerLoop, laneLoop]) {
      expect(el.style.backgroundColor).toBe('var(--aus-loop-band)');
      expect(el.style.borderLeft).toContain('var(--aus-loop-edge)');
      expect(el.style.borderRight).toContain('var(--aus-loop-edge)');
    }

    // Item 15: default height is lanes + 1 empty lane, min 160px
    const section = container.querySelector('section[aria-label="Arranger"]') as HTMLElement;
    expect(section.style.minHeight).toBe('160px');
    expect(Number(section.getAttribute('data-default-height'))).toBe(getArrangerDefaultHeightPx(doc));
    expect(getArrangerDefaultHeightPx({ lanes: [], sections: [] })).toBe(160);
    expect(screen.getByTestId('arranger-empty-lane')).toBeTruthy();
  });

});

describe('Round 3 review — selection ring, accent playhead, sticky headers past bar 9', () => {
  beforeEach(() => {
    clearClipPeaksCache();
    useSelection.getState().set(null);
    useListeningStore.getState().sync({
      revision: 42,
      monitor: { solo: [], mute: [] },
      ab: { enabled: false, active: 'A', revA: null, revB: null },
      loop: null,
      focusedLaneId: null,
      renderingStems: false,
    });
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute('data-ct-theme');
    vi.restoreAllMocks();
  });

  it('draws a 2px accent selection ring with a 2px --ct-bg gap on blue lane clips and sections in Dark and Light', () => {
    const doc = createFixtureDoc();
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.setAttribute('data-ct-theme', theme);
      useSelection.getState().set(null);
      const { container, unmount } = render(
        <ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={makeApi()} />,
      );

      // clip1 is on lane1 (hue 0 = blue lane)
      const blueClip = container.querySelector('[data-agent-id="clip:clip1"]') as HTMLElement;
      expect(blueClip.getAttribute('data-lane-hue')).toBe('0');
      expect(blueClip.getAttribute('data-selected')).toBeNull();
      expect(blueClip.style.outline).toBe('');

      fireEvent.click(blueClip);
      expect(blueClip.getAttribute('data-selected')).toBe('true');
      expect(blueClip.style.outlineWidth).toBe('2px');
      expect(blueClip.style.outlineStyle).toBe('solid');
      expect(blueClip.style.outlineColor).toBe('var(--aus-selection-ring)');
      expect(blueClip.style.outlineOffset).toBe('2px');
      expect(blueClip.style.boxShadow).toBe('0 0 0 2px var(--aus-selection-gap)');
      expect(blueClip.style.zIndex).toBe('10');

      // Section selection also gets the 2px accent ring with 2px --ct-bg gap
      const sec1 = container.querySelector('[data-agent-id="section:sec1"]') as HTMLElement;
      fireEvent.click(sec1);
      expect(sec1.getAttribute('data-selected')).toBe('true');
      expect(sec1.style.outlineWidth).toBe('2px');
      expect(sec1.style.outlineStyle).toBe('solid');
      expect(sec1.style.outlineColor).toBe('var(--aus-selection-ring)');
      expect(sec1.style.outlineOffset).toBe('2px');
      expect(sec1.style.boxShadow).toBe('0 0 0 2px var(--aus-selection-gap)');

      unmount();
    }
  });

  it('uses the accent colour prominently for the playhead while playing across ruler and lanes', () => {
    const doc = createFixtureDoc();
    render(
      <ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={makeApi()} />,
    );

    const rulerPlayhead = screen.getByTestId('playhead-ruler');
    const rulerCap = screen.getByTestId('playhead-ruler-cap');
    const lane1Playhead = screen.getByTestId('playhead-lane-lane1');
    const emptyLanePlayhead = screen.getByTestId('playhead-empty-lane');

    expect(rulerPlayhead.getAttribute('data-playing')).toBe('false');
    expect(rulerPlayhead.style.backgroundColor).toBe('var(--ct-accent)');

    // Start project playback at bar 2 beat 1 (beat 4 of 64)
    fireEvent(
      window,
      new CustomEvent('aus:playhead', {
        detail: { beat: 4, sec: 2, playing: true, loop: null, source: 'project' },
      }),
    );

    for (const el of [rulerPlayhead, lane1Playhead, emptyLanePlayhead]) {
      expect(el.getAttribute('data-playing')).toBe('true');
      expect(el.style.backgroundColor).toBe('var(--ct-accent)');
      expect(el.style.width).toBe('2px');
      expect(el.style.zIndex).toBe('15');
    }
    expect(rulerCap.style.backgroundColor).toBe('var(--ct-accent)');

    // Stop playback
    fireEvent(
      window,
      new CustomEvent('aus:playhead', {
        detail: { beat: 4, sec: 2, playing: false, loop: null, source: 'project' },
      }),
    );
    expect(rulerPlayhead.getAttribute('data-playing')).toBe('false');
    expect(rulerPlayhead.style.backgroundColor).toBe('var(--ct-accent)');
    expect(rulerPlayhead.style.width).toBe('1px');
  });

  it('keeps lane headers and bar ruler sticky when scrolling horizontally past bar 9', () => {
    const doc = createFixtureDoc({ bars: 16 });
    const { container, rerender } = render(
      <ArrangerPanel slug="demo" doc={doc} revision={42} changedIds={new Set()} api={makeApi()} />,
    );

    const scrollEl = screen.getByTestId('arranger-scroll');
    expect(scrollEl.className).toContain('overflow-auto');

    // Inner track includes the same header width used by sticky labels (16 bars * 80px + 176px header = 1456px)
    const innerTrack = scrollEl.firstElementChild as HTMLElement;
    expect(innerTrack.style.width).toBe(`calc(${16 * 80}px + var(--aus-track-header-w))`);

    // Bar 9..16 are rendered in the bar ruler; bar 9 starts at 50% (beat 32 / 64)
    const ruler = screen.getByTestId('bar-ruler');
    const bar9 = Array.from(ruler.children).find((c) => c.textContent === '9') as HTMLElement;
    expect(bar9).toBeTruthy();
    expect(bar9.style.left).toBe('50%');

    // Scroll horizontally past bar 9 (bar 9 offset = 8 * 80 = 640px)
    scrollEl.scrollLeft = 720;
    expect(scrollEl.scrollLeft).toBe(720);

    // Sticky rows (sections + bar ruler) stay pinned vertically; sticky left headers stay pinned horizontally
    const sectionsRow = screen.getByTestId('sections-row');
    const rulerRow = screen.getByTestId('bar-ruler-row');
    expect(sectionsRow.className).toContain('sticky');
    expect(sectionsRow.className).toContain('top-0');
    expect(sectionsRow.className).toContain('z-30');
    expect(rulerRow.className).toContain('sticky');
    expect(rulerRow.className).toContain('z-30');
    expect(rulerRow.style.top).toBe('26px');

    const stickyLeftEls = [
      screen.getByTestId('sections-sticky-header'),
      screen.getByTestId('bars-sticky-header'),
      screen.getByTestId('lane-header-lane1'),
      screen.getByTestId('lane-header-lane2'),
    ];
    for (const el of stickyLeftEls) {
      expect(el.className).toContain('sticky');
      expect(el.className).toContain('left-0');
      expect(el.className).toContain('z-50');
      expect(el.className).toContain('isolate');
      expect(el.style.backgroundColor).toBe('var(--ct-bg)');

      // Verify no intermediate ancestor between arranger-scroll and the sticky header breaks stickiness with overflow
      let parent = el.parentElement;
      while (parent && parent !== scrollEl) {
        expect(parent.className).not.toMatch(/\boverflow-(hidden|auto|scroll)\b/);
        parent = parent.parentElement;
      }
      expect(parent).toBe(scrollEl);
    }

    // Lane tracks stay on z-0 below sticky lane headers (z-20)
    const lane1Track = container.querySelector('[data-testid="lane-track-lane1"]') as HTMLElement;
    expect(lane1Track.className).toContain('z-0');
    expect(screen.getByTestId('lane-header-lane1').className).toContain('z-50');

    // Without sections, bar ruler sticks at top: 0px
    rerender(
      <ArrangerPanel
        slug="demo"
        doc={createFixtureDoc({ bars: 16, sections: [] })}
        revision={42}
        changedIds={new Set()}
        api={makeApi()}
      />,
    );
    expect(screen.getByTestId('bar-ruler-row').style.top).toBe('0px');
  });
});


it('keeps sticky header backgrounds opaque without host theme tokens', () => {
  const style = document.createElement('style');
  const themeCss = readFileSync('src/app/theme.css', 'utf8');
  const defaultTokens = /:root,\s*:root\[data-ct-theme="dark"\]\s*\{[^}]+\}/.exec(themeCss)?.[0];
  expect(defaultTokens).toBeTruthy();
  style.textContent = defaultTokens!;
  document.head.appendChild(style);
  const rootStyle = document.documentElement.getAttribute('style');
  const theme = document.documentElement.getAttribute('data-ct-theme');
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute('data-ct-theme');
  try {
    render(<ArrangerPanel slug="demo" doc={createFixtureDoc()} revision={42} changedIds={new Set()} api={makeApi()} />);
    for (const id of ['bars-sticky-header', 'lane-header-lane1']) {
      const color = getComputedStyle(screen.getByTestId(id)).backgroundColor;
      expect(color).not.toBe('transparent');
      expect(color).not.toBe('rgba(0, 0, 0, 0)');
      expect(color).toBe('#0d1117');
    }
  } finally {
    style.remove();
    if (rootStyle === null) document.documentElement.removeAttribute('style'); else document.documentElement.setAttribute('style', rootStyle);
    if (theme === null) document.documentElement.removeAttribute('data-ct-theme'); else document.documentElement.setAttribute('data-ct-theme', theme);
  }
});
