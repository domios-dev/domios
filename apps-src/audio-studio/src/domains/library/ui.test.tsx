// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiModule from '../../app/api';
import { useSelection } from '../../app/selection';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { LibraryPanel, resolveSampleLaneHueIndex, SamplePanel, useLibraryView } from './ui';

function makeDoc(opts: { empty?: boolean } = {}): ProjectDoc {
  if (opts.empty) {
    return {
      schema: 'aus.project/1',
      slug: 'empty-demo',
      title: 'Empty',
      revision: 1,
      sampleRate: 48000,
      tempo: { bpm: 120, sig: [4, 4] },
      bars: 8,
      nextId: {},
      samples: [],
      instruments: [],
      patterns: [],
      sections: [],
      lanes: [],
      clips: [],

    };
  }
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision: 10,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: {},
    samples: [
      {
        id: 'smp1',
        name: 'Warm bell tone',
        file: 'media/bell.wav',
        sha256: 'a'.repeat(64),
        durationSec: 1.5,
        sampleRate: 48000,
        channels: 1,
        rootNote: 60,
        loop: { startSec: 0.15, endSec: 0.85 },
        slices: [
          { id: 'slc1', name: 'Attack', startSec: 0.0, endSec: 0.3 },
          { id: 'slc2', name: 'Tail', startSec: 0.3, endSec: 1.5 },
        ],
        tags: [],
      },
      {
        id: 'smp2',
        name: 'Drum loop 120',
        file: 'media/drums.wav',
        sha256: 'b'.repeat(64),
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 2,
        slices: [
          { id: 'slc3', name: 'Kick', startSec: 0, endSec: 0.5 },
          { id: 'slc4', name: 'Snare', startSec: 0.5, endSec: 1.0 },
        ],
        tags: [],
      },
      {
        id: 'smp3',
        name: 'Unused texture',
        file: 'media/unused.wav',
        sha256: 'c'.repeat(64),
        durationSec: 3.25,
        sampleRate: 44100,
        channels: 2,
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
    patterns: [
      {
        id: 'pat1',
        name: 'Bell motif',
        instrumentId: 'ins1',
        lengthBeats: 16,
        notes: Array.from({ length: 11 }, (_, i) => ({
          id: `n${i + 1}`,
          pitch: 60 + (i % 5),
          startBeat: i,
          durBeats: 1,
          velocity: 0.8,
        })),
      },
    ],
    sections: [],
    lanes: [
      {
        id: 'lane1',
        name: 'Lead bell',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: -2,
        pan: 0,
        mute: false,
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
        lengthBeats: 32,
        source: { kind: 'sample', sampleId: 'smp2' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
    ],

  };
}

function makeStubApi(): UiApi {
  return {
    url: (p) => `./api/${p}`,
    get: vi.fn(async (p: string) => {
      if (p.includes('/peaks')) return { peaks: [[-0.6, 0.6], [-0.3, 0.4]] };
      if (p.includes('/transients')) return { onsets: [0.05, 0.3] };
      return {};
    }) as UiApi['get'],
    getText: vi.fn(async () => ''),
    post: vi.fn(async () => ({})) as UiApi['post'],
    ops: vi.fn(async () => {
      throw new Error('owner read-only');
    }),
  };
}

beforeEach(() => {
  useSelection.getState().set(null);
  useLibraryView.getState().selectSample(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { domios?: unknown }).domios;
});

describe('LibraryPanel (visual review round 1 items 5, 12, 16)', () => {
  it('renders shared hover rows (not boxes) with formatted meta and hides drop zone when non-empty', () => {
    const doc = makeDoc();
    render(
      <LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );

    // Drop zone hidden when samples exist and not dragging
    expect(screen.queryByTestId('sample-drop-zone')).toBeNull();

    // Meaningful meta via format.ts (using NBSP in units)
    const bellRow = screen.getByRole('button', { name: /Warm bell tone/ });
    expect(bellRow.textContent).toMatch(/1\.50\s+s · 2 slices/);
    expect(bellRow.className).toContain('hover:bg-[var(--ct-bg-hover)]');
    expect(bellRow.className).not.toContain('border ');

    const instRow = screen.getByRole('button', { name: /Fitted bell/ });
    expect(instRow.textContent).toContain('Additive');

    const patRow = screen.getByRole('button', { name: /Bell motif/ });
    expect(patRow.textContent).toContain('4 bars · 11 notes');
  });

  it('shows dashed drop zone when empty and on dragover/dragleave when non-empty', () => {
    const emptyDoc = makeDoc({ empty: true });
    const { rerender } = render(
      <LibraryPanel slug="empty-demo" doc={emptyDoc} revision={1} changedIds={new Set()} api={makeStubApi()} />,
    );
    const emptyZone = screen.getByTestId('sample-drop-zone');
    expect(emptyZone.getAttribute('data-state')).toBe('empty');

    const doc = makeDoc();
    rerender(
      <LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );
    expect(screen.queryByTestId('sample-drop-zone')).toBeNull();

    const panel = screen.getByTestId('library-panel');
    fireEvent.dragEnter(panel);
    const dragZone = screen.getByTestId('sample-drop-zone');
    expect(dragZone.getAttribute('data-state')).toBe('dragging');
    expect(dragZone.textContent).toContain('Drop audio files to add');

    fireEvent.dragLeave(panel);
    expect(screen.queryByTestId('sample-drop-zone')).toBeNull();
  });

  it('shows progress while uploading and refused state with reason when rejected', async () => {
    const doc = makeDoc();
    let resolveUpload!: (val: Awaited<ReturnType<typeof apiModule.uploadSampleFile>>) => void;
    const uploadSpy = vi.spyOn(apiModule, 'uploadSampleFile').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );

    render(
      <LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );

    const input = screen.getByLabelText('Upload audio sample') as HTMLInputElement;

    // 1. Client-side refusal for non-audio file shows single line with --ct-err dot (not a red banner) + collapsed Details
    const badFile = new File(['hello'], 'readme.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [badFile] } });
    const clientRefused = await screen.findByTestId('sample-upload-refused');
    expect(clientRefused.style.backgroundColor).toBe('var(--ct-surface)');
    expect(clientRefused.style.borderColor).toBe('var(--ct-border)');
    expect(screen.getByTestId('sample-refused-dot').style.backgroundColor).toBe('var(--ct-err)');
    expect(screen.getByTestId('sample-refused-line').textContent).toBe(
      "Couldn't add readme.txt: this file type isn't supported.",
    );
    const details = screen.getByTestId('sample-refused-details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('text/plain');
    expect(details.textContent).toContain('5 B');
    expect(uploadSpy).not.toHaveBeenCalled();

    // Dismiss clears refusal
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss sample error' }));
    expect(screen.queryByTestId('sample-upload-refused')).toBeNull();

    // 2. Valid WAV triggers progress state until resolved
    const wavFile = new File([new Uint8Array([82, 73, 70, 70])], 'snare.wav', { type: 'audio/wav' });
    fireEvent.change(input, { target: { files: [wavFile] } });
    const progress = await screen.findByTestId('sample-upload-progress');
    expect(progress.getAttribute('role')).toBe('progressbar');
    expect(progress.textContent).toContain('Adding snare.wav');

    resolveUpload({ sample: doc.samples[0], revision: 11, entryId: 'e11', reusedMedia: false });
    await waitFor(() => {
      expect(screen.queryByTestId('sample-upload-progress')).toBeNull();
    });

    // 3. Server refusal surfaces exact backend reason in single-line pattern + collapsed Details
    uploadSpy.mockRejectedValueOnce(new Error('Only WAV files are supported without ffmpeg.'));
    const oggFile = new File([new Uint8Array([1, 2, 3])], 'loop.ogg', { type: 'audio/ogg' });
    fireEvent.change(input, { target: { files: [oggFile] } });
    const serverRefused = await screen.findByTestId('sample-upload-refused');
    expect(screen.getByTestId('sample-refused-line').textContent).toBe(
      "Couldn't add loop.ogg: Only WAV files are supported without ffmpeg.",
    );
    expect(serverRefused.textContent).toContain('audio/ogg');
    expect(serverRefused.textContent).toContain('3 B');
  });

  it('uses window.domios.onDrag for drag hover count/kinds and early refusal before drop', async () => {
    const doc = makeDoc();
    let dragHandler: ((ev: { phase: 'enter' | 'over' | 'leave'; count?: number; kinds?: string[] }) => void) | null =
      null;
    window.domios = {
      onDrag(fn) {
        dragHandler = fn;
        return () => {
          dragHandler = null;
        };
      },
      onFiles: () => () => {},
      onFilesProgress: () => () => {},
    };

    render(
      <LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );

    expect(screen.queryByTestId('sample-drop-zone')).toBeNull();
    expect(dragHandler).not.toBeNull();

    // Valid audio drag shows count & kinds
    dragHandler!({ phase: 'enter', count: 2, kinds: ['wav', 'mp3'] });
    const dragZone = await screen.findByTestId('sample-drop-zone');
    expect(dragZone.getAttribute('data-state')).toBe('dragging');
    expect(dragZone.getAttribute('data-refused')).toBeNull();
    expect(dragZone.textContent).toContain('2 audio files');
    expect(dragZone.textContent).toContain('.wav');
    expect(dragZone.textContent).toContain('.mp3');

    // Unsupported extension shows refusal BEFORE drop
    dragHandler!({ phase: 'over', count: 1, kinds: ['pdf'] });
    await waitFor(() => {
      const refusedZone = screen.getByTestId('sample-drop-zone');
      expect(refusedZone.getAttribute('data-state')).toBe('dragging');
      expect(refusedZone.getAttribute('data-refused')).toBe('true');
      expect(refusedZone.textContent).toContain('.pdf');
      expect(refusedZone.textContent).toMatch(/Unsupported format/i);
    });

    // Leave clears dragging state
    dragHandler!({ phase: 'leave' });
    await waitFor(() => {
      expect(screen.queryByTestId('sample-drop-zone')).toBeNull();
    });
  });

  it('handles host-inbox drops via POST samples/import-inbox with onFilesProgress and doc refresh', async () => {
    const doc = makeDoc();
    let filesHandler: ((ev: any) => void) | null = null;
    let progressHandler: ((ev: any) => void) | null = null;
    window.domios = {
      onDrag: () => () => {},
      onFiles(fn) {
        filesHandler = fn;
        return () => {
          filesHandler = null;
        };
      },
      onFilesProgress(fn) {
        progressHandler = fn;
        return () => {
          progressHandler = null;
        };
      },
    };

    let resolveImport!: (val: unknown) => void;
    const api = makeStubApi();
    (api.post as ReturnType<typeof vi.fn>).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve;
        }),
    );

    const refreshSpy = vi.fn();
    window.addEventListener('aus:doc-refresh', refreshSpy);

    render(<LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={api} />);

    // Host copy progress drives R3 progress bar
    progressHandler!({
      dropId: 'd1',
      phase: 'copying',
      fileIndex: 0,
      fileCount: 2,
      fileName: 'kick.wav',
      bytesCopied: 500,
      totalBytes: 1000,
    });
    const hostProg = await screen.findByTestId('sample-upload-progress');
    expect(hostProg.getAttribute('aria-valuenow')).toBe('50');
    expect(hostProg.textContent).toContain('1 of 2');
    expect(hostProg.textContent).toContain('kick.wav');

    // Host delivers inbox file -> calls POST projects/demo/samples/import-inbox
    filesHandler!({
      ok: true,
      source: 'host-inbox',
      dropId: 'd1',
      files: [{ path: '.domios-inbox/d1/kick.wav', name: 'kick.wav', size: 2048, mime: 'audio/wav' }],
    });

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('projects/demo/samples/import-inbox', {
        path: '.domios-inbox/d1/kick.wav',
        name: 'kick.wav',
      });
    });

    resolveImport({ sample: { ...doc.samples[0], id: 'smp9', name: 'kick.wav' }, revision: 11 });

    await waitFor(() => {
      expect(screen.queryByTestId('sample-upload-progress')).toBeNull();
    });
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(useLibraryView.getState().selectedSampleId).toBe('smp9');
    window.removeEventListener('aus:doc-refresh', refreshSpy);
  });

  it('surfaces one-sentence refusals for directory_not_allowed, drop_size_cap_exceeded, and unsupported files without raw codes', async () => {
    const doc = makeDoc();
    let filesHandler: ((ev: any) => void) | null = null;
    window.domios = {
      onDrag: () => () => {},
      onFiles(fn) {
        filesHandler = fn;
        return () => {
          filesHandler = null;
        };
      },
      onFilesProgress: () => () => {},
    };

    const api = makeStubApi();
    render(<LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={api} />);

    // 1. Top-level directory_not_allowed: single line with --ct-err dot + collapsed Details (no red banner, no raw code)
    filesHandler!({ ok: false, source: 'host-inbox', error: 'directory_not_allowed' });
    const dirAlert = await screen.findByTestId('sample-upload-refused');
    expect(dirAlert.style.borderColor).toBe('var(--ct-border)');
    expect(dirAlert.style.backgroundColor).toBe('var(--ct-surface)');
    expect(screen.getByTestId('sample-refused-dot').style.backgroundColor).toBe('var(--ct-err)');
    expect(screen.getByTestId('sample-refused-line').textContent).toBe(
      "Couldn't add folder: folders aren't supported.",
    );
    const dirDetails = screen.getByTestId('sample-refused-details') as HTMLDetailsElement;
    expect(dirDetails.open).toBe(false);
    expect(dirDetails.textContent).toContain('inode/directory');
    expect(dirAlert.textContent).not.toContain('directory_not_allowed');

    // 2. Top-level drop_size_cap_exceeded with maxBytes: single line + collapsed Details with size/limit
    filesHandler!({
      ok: false,
      source: 'host-inbox',
      error: 'drop_size_cap_exceeded',
      maxBytes: 2 * 1024 * 1024 * 1024,
    });
    await waitFor(() => {
      const capAlert = screen.getByTestId('sample-upload-refused');
      expect(screen.getByTestId('sample-refused-line').textContent).toBe(
        "Couldn't add files: exceeds the 2 GB size limit.",
      );
      const capDetails = screen.getByTestId('sample-refused-details') as HTMLDetailsElement;
      expect(capDetails.open).toBe(false);
      expect(capDetails.textContent).toContain('2 GB');
      expect(capAlert.textContent).not.toContain('drop_size_cap_exceeded');
    });

    // 3. Per-file unsupported format + per-file directory error: single summary line + collapsed Details with MIME and size
    filesHandler!({
      ok: true,
      source: 'host-inbox',
      files: [
        { path: '.domios-inbox/notes.txt', name: 'notes.txt', size: 12, mime: 'text/plain' },
        { path: '.domios-inbox/folder', name: 'folder', error: 'directory_not_allowed' },
      ],
    });
    await waitFor(() => {
      const multiAlert = screen.getByTestId('sample-upload-refused');
      expect(screen.getByTestId('sample-refused-line').textContent).toContain('notes.txt');
      expect(screen.getByTestId('sample-refused-line').textContent).toContain('folder');
      const multiDetails = screen.getByTestId('sample-refused-details') as HTMLDetailsElement;
      expect(multiDetails.open).toBe(false);
      expect(multiDetails.textContent).toContain('text/plain');
      expect(multiDetails.textContent).toContain('12 B');
      expect(multiDetails.textContent).toContain('inode/directory');
      expect(multiAlert.textContent).not.toContain('directory_not_allowed');
    });
    expect(api.post).not.toHaveBeenCalled();

    // 4. Backend path_not_allowed refusal maps to clean owner sentence
    const err = Object.assign(new Error('path_not_allowed'), {
      status: 403,
      body: { error: 'path_not_allowed', message: 'Dropped file path must resolve inside the app inbox.' },
    });
    (api.post as ReturnType<typeof vi.fn>).mockRejectedValueOnce(err);
    filesHandler!({
      ok: true,
      source: 'host-inbox',
      files: [{ path: '/outside/evil.wav', name: 'evil.wav', size: 128, mime: 'audio/wav' }],
    });
    await waitFor(() => {
      const pathAlert = screen.getByTestId('sample-upload-refused');
      expect(pathAlert.textContent).toContain('evil.wav');
      expect(pathAlert.textContent).toMatch(/app inbox/i);
      expect(pathAlert.textContent).not.toContain('path_not_allowed');
    });
  });

  it('uploads bytes via existing upload route for html5 bridge drops and keeps native HTML5 drop when bridge is absent', async () => {
    const doc = makeDoc();
    let filesHandler: ((ev: any) => void) | null = null;
    window.domios = {
      onFiles(fn) {
        filesHandler = fn;
        return () => {
          filesHandler = null;
        };
      },
    };

    const uploadSpy = vi
      .spyOn(apiModule, 'uploadSampleFile')
      .mockResolvedValue({ sample: doc.samples[0], revision: 11, entryId: 'e11', reusedMedia: false });

    const { unmount } = render(
      <LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );

    const wavFile = new File([new Uint8Array([82, 73, 70, 70])], 'web-drop.wav', { type: 'audio/wav' });
    filesHandler!({
      ok: true,
      source: 'html5',
      files: [{ file: wavFile, name: 'web-drop.wav', size: 4, mime: 'audio/wav' }],
    });

    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledWith('demo', wavFile);
    });

    unmount();
    delete (window as { domios?: unknown }).domios;

    // Without window.domios.onFiles, native HTML5 drop works as before
    render(
      <LibraryPanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );
    const panel = screen.getByTestId('library-panel');
    const fallbackWav = new File([new Uint8Array([82, 73, 70, 70])], 'native-drop.wav', { type: 'audio/wav' });
    fireEvent.drop(panel, { dataTransfer: { files: [fallbackWav] } });
    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledWith('demo', fallbackWav);
    });
  });
});

describe('SamplePanel (visual review round 1 items 2, 6, 10, 16)', () => {
  it('draws waveform in the lane hue (or --ct-fg at 70% when unused) on a --ct-bg canvas, neutral loop band with accent edges, thin hue slice lines, and formatted units', () => {
    const doc = makeDoc();

    // Instrument-sourced sample -> lane 0 hue; audio clip sample -> lane 1 hue; unused -> null
    expect(resolveSampleLaneHueIndex(doc, doc.samples[0])).toBe(0);
    expect(resolveSampleLaneHueIndex(doc, doc.samples[1])).toBe(1);
    expect(resolveSampleLaneHueIndex(doc, doc.samples[2])).toBeNull();

    const { container, rerender } = render(
      <SamplePanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );

    const canvas = screen.getByTestId('sample-waveform-canvas');
    expect(canvas.getAttribute('data-lane-hue')).toBe('0');
    expect(canvas.getAttribute('data-wave-color')).toBe('var(--aus-hue-0)');
    expect((canvas as HTMLCanvasElement).style.backgroundColor).toBe('var(--ct-bg)');

    // Loop band uses neutral --aus-loop-band with --aus-loop-edge borders
    const loopBand = screen.getByTestId('sample-loop-band');
    expect(loopBand.style.background).toContain('--aus-loop-band');
    expect(loopBand.style.borderLeft).toContain('--aus-loop-edge');
    expect(loopBand.style.borderRight).toContain('--aus-loop-edge');

    // Slices are 1px hairlines in --ct-border (no zebra shading; only loop band shades)
    const slc1 = container.querySelector('[data-agent-id="slc1"]') as HTMLElement;
    const slc2 = container.querySelector('[data-agent-id="slc2"]') as HTMLElement;
    expect(slc1.className).toContain('w-px');
    expect(slc1.getAttribute('data-slice-color')).toBe('var(--ct-border)');
    expect(slc1.style.background).toBe('var(--ct-border)');
    expect(slc2.style.background).toBe('var(--ct-border)');
    expect(slc1.textContent).toBe('Attack');

    // Selecting a slice on the blue lane (hue 0) shows a 2px accent ring with 2px --ct-bg gap and no shaded fill
    fireEvent.click(slc1);
    expect(slc1.getAttribute('data-selected')).toBe('true');
    const selectionRange = screen.getByTestId('sample-selection-range');
    expect(selectionRange.style.background).toBe('transparent');
    expect(selectionRange.style.boxShadow).toBe(
      'inset 0 0 0 2px var(--aus-selection-ring), inset 0 0 0 4px var(--aus-selection-gap)',
    );
    const slc1Label = screen.getByTestId('slice-label-slc1');
    expect(slc1Label.style.outlineWidth).toBe('2px');
    expect(slc1Label.style.outlineStyle).toBe('solid');
    expect(slc1Label.style.outlineColor).toBe('var(--aus-selection-ring)');
    expect(slc1Label.style.outlineOffset).toBe('2px');
    expect(slc1Label.style.boxShadow).toBe('0 0 0 2px var(--aus-selection-gap)');

    // Header uses format.ts units ("48 kHz · Mono", "1.50 s", "Root C4")
    expect(container.textContent).toMatch(/1\.50\s+s/);
    expect(container.textContent).toMatch(/48\s+kHz/);
    expect(container.textContent).toContain('Mono');
    expect(container.textContent).toContain('Root C4');

    // Switching to unused sample falls back to --ct-fg at 70%
    useLibraryView.getState().selectSample('smp3');
    rerender(
      <SamplePanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
    );
    const unusedCanvas = screen.getByTestId('sample-waveform-canvas');
    expect(unusedCanvas.getAttribute('data-lane-hue')).toBe('none');
    expect(unusedCanvas.getAttribute('data-wave-color')).toBe('var(--ct-fg)');
    expect(unusedCanvas.getAttribute('data-wave-alpha')).toBe('0.7');
    expect(container.textContent).toContain('Stereo');
  });

  it('uses updated empty-project copy in LibraryPanel and SamplePanel', () => {
    const emptyDoc = makeDoc({ empty: true });
    const { container } = render(
      <div>
        <LibraryPanel slug="empty-demo" doc={emptyDoc} revision={0} changedIds={new Set()} api={makeStubApi()} />
        <SamplePanel slug="empty-demo" doc={emptyDoc} revision={0} changedIds={new Set()} api={makeStubApi()} />
      </div>,
    );

    expect(container.textContent).toContain('WAV, MP3, FLAC or OGG');
    expect(container.textContent).not.toContain('browser-decodable audio');
    expect(container.textContent).toContain('Add a sample to see its waveform and slices.');
    expect(container.textContent).not.toContain('Import a WAV file in the Library panel');
  });

  it('shows 2px accent ring with 2px --ct-bg gap when a slice is selected via item selection in Dark and Light', () => {
    const doc = makeDoc();
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.setAttribute('data-ct-theme', theme);
      useSelection.getState().set({ kind: 'item', targetId: 'slc2' });

      const { unmount } = render(
        <SamplePanel slug="demo" doc={doc} revision={10} changedIds={new Set()} api={makeStubApi()} />,
      );

      const range = screen.getByTestId('sample-selection-range');
      expect(range.getAttribute('data-selected-slice-id')).toBe('slc2');
      expect(range.style.background).toBe('transparent');
      expect(range.style.boxShadow).toBe(
        'inset 0 0 0 2px var(--aus-selection-ring), inset 0 0 0 4px var(--aus-selection-gap)',
      );
      const label = screen.getByTestId('slice-label-slc2');
      expect(label.style.outlineWidth).toBe('2px');
      expect(label.style.outlineStyle).toBe('solid');
      expect(label.style.outlineColor).toBe('var(--aus-selection-ring)');
      expect(label.style.outlineOffset).toBe('2px');
      expect(label.style.boxShadow).toBe('0 0 0 2px var(--aus-selection-gap)');

      unmount();
    }
    document.documentElement.removeAttribute('data-ct-theme');
  });
});
