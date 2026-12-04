// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EmbedRouter } from './EmbedRouter';

const project = { title: 'Scratch song', bars: 4, tempo: { bpm: 120, sig: [4, 4] }, lanes: [{ id: 'lane1' }], clips: [{ laneId: 'lane1', startBeat: 0, lengthBeats: 4 }] };
const result = { file: 'scratch/1/mix.wav', revision: 1, durationSec: 8, lufs: -14, peakDbfs: -1 };
const job = (state: string) => ({ state, stage: 'render', progress: 0.4, etaSec: 3, level: { peakDb: -3, rmsDb: -12 }, result });
function setup(state: string, readOnly = false) {
  const embedState = vi.fn();
  window.domios = { embed: { readOnly }, embedState, ready: vi.fn() } as any;
  vi.stubGlobal('EventSource', class { onopen = null; addEventListener() {} close() {} });
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input.endsWith('/render-job')) return Response.json(job(state));
    if (input.endsWith('/renders')) return Response.json({ renders: [1, 0].map((revision) => ({ revision, durationSec: 8, loudnessLufs: -14, peakDbfs: -1 })) });
    return Response.json(project);
  }));
  return embedState;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.domios; });
it('shows real rendering state and publishes a snapshot', async () => {
  const publish = setup('rendering');
  render(<EmbedRouter view="render-progress" params={{ project: 'scratch' }} />);
  expect(await screen.findByText(/render · 40%/)).toBeTruthy();
  expect(screen.getByText(/−3.0 dBFS peak/)).toBeTruthy();
  await waitFor(() => expect(publish).toHaveBeenCalledWith(expect.objectContaining({ progress: 40 })));
});
it('refreshes from server events and closes the idle event stream on unmount', async () => {
  let state = 'idle';
  let stream!: { onopen: (() => void) | null; handlers: Record<string, () => void>; close: ReturnType<typeof vi.fn> };
  setup('rendering');
  vi.stubGlobal('EventSource', class {
    onopen = null; handlers: Record<string, () => void> = {}; close = vi.fn();
    constructor() { stream = this; }
    addEventListener(type: string, handler: () => void) { this.handlers[type] = handler; }
  });
  vi.stubGlobal('fetch', vi.fn(async (input: string) => input.endsWith('/render-job') ? Response.json(job(state)) : Response.json(project)));
  const view = render(<EmbedRouter view="render-progress" params={{ project: 'scratch' }} />);
  await screen.findByText('Ready to render.');
  state = 'rendering'; act(() => stream.handlers.render_started());
  await screen.findByText(/render · 40%/);
  state = 'done'; act(() => stream.handlers.render_done());
  expect(await screen.findByRole('button', { name: 'Play Mix' })).toBeTruthy();
  expect(stream.close).not.toHaveBeenCalled();
  view.unmount();
  expect(stream.close).toHaveBeenCalled();
});
it('shows a completed result without exposing its path or unavailable folder action', async () => {
  setup('done'); render(<EmbedRouter view="render-progress" params={{ project: 'scratch' }} />);
  expect(await screen.findByText(/mix.wav · 0:08 · −14.0 LUFS · −1.0 dBFS/)).toBeTruthy();
  expect(screen.queryByText(/scratch\/1/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Show in folder' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Play Mix' })).toBeTruthy();
  expect(document.querySelector('audio')).toBeNull();
});
it('offers retry on failure only when writable', async () => {
  setup('failed'); const first = render(<EmbedRouter view="render-progress" params={{ project: 'scratch' }} />);
  expect(await screen.findByText(/Couldn't render the mix/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/projects/scratch/render', expect.objectContaining({ method: 'POST' })));
  first.unmount(); setup('failed', true);
  render(<EmbedRouter view="render-progress" params={{ project: 'scratch' }} />);
  await screen.findByText(/Couldn't render the mix/);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});
it('reveals only the server-authorized path after an owner gesture', async () => {
  setup('done');
  const revealPath = vi.fn();
  window.domios!.revealPath = revealPath;
  vi.stubGlobal('fetch', vi.fn(async (input: string) => input.endsWith('/render-job') ? Response.json({ ...job('done'), result: { ...result, revealPath: '/allowed/mix.wav' } }) : Response.json(project)));
  render(<EmbedRouter view="render-progress" params={{ project: 'scratch' }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show in folder' }));
  expect(revealPath).toHaveBeenCalledWith('/allowed/mix.wav');
  expect(screen.queryByText('/allowed/mix.wav')).toBeNull();
});
it('renders A/B without opening media', async () => {
  setup('idle'); render(<EmbedRouter view="mix" params={{ project: 'scratch' }} />);
  expect(await screen.findByRole('button', { name: 'Play Latest mix' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Play Previous mix' })).toBeTruthy();
  expect(document.querySelector('audio')).toBeNull();
});
it('shows a quick preview only for a valid range and track', async () => {
  setup('idle'); const view = render(<EmbedRouter view="play" params={{ project: 'scratch', from: 2, to: 4, track: 'lane1' }} />);
  expect(await screen.findByText('Quick preview')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Play Arrangement' })).toBeTruthy();
  view.rerender(<EmbedRouter view="play" params={{ project: 'scratch', from: 4, to: 2 }} />);
  expect(screen.queryByRole('button', { name: 'Play Arrangement' })).toBeNull();
  expect(screen.getByText('Preview unavailable.')).toBeTruthy();
});
