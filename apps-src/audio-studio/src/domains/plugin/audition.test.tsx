// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectDoc, UiApi } from '../../shared/contract';
import { InstrumentPanel } from '../synth/ui';
import { createBrowserWam } from './browser';
import { useSelection } from '../../app/selection';

const schedule = vi.fn();
const destroy = vi.fn();
vi.mock('./browser', () => ({ createBrowserWam: vi.fn().mockImplementation(async () => ({ node: { connect: vi.fn() }, schedule, destroy })) }));
class FakeAudioContext { currentTime = 0; state = 'running'; destination = {}; close = async () => {}; }
afterEach(() => { cleanup(); useSelection.getState().set(null); vi.unstubAllGlobals(); vi.clearAllMocks(); });
it('auditions a pinned instrument and insert with ordered MIDI events', async () => {
  vi.stubGlobal('AudioContext', FakeAudioContext);
  const pin = { id: 'sine', version: '1', sha256: 'a'.repeat(64) }, fx = { ...pin, id: 'fx' };
  const doc: ProjectDoc = { schema: 'aus.project/1', slug: 'x', title: 'X', revision: 1, sampleRate: 48000, tempo: { bpm: 120, sig: [4, 4] }, bars: 1, nextId: {}, samples: [], instruments: [{ id: 'ins1', name: 'Sine', engine: 'wam', plugin: pin, params: { gain: 0.5 }, version: 1 }], patterns: [], sections: [], lanes: [{ id: 'lane1', name: 'Sine', kind: 'instrument', instrumentId: 'ins1', stem: 'sine', gainDb: 0, pan: 0, mute: false, solo: false, inserts: [{ slot: 1, plugin: fx, params: { gain: 0.4 }, state: {} }] }], clips: [] };
  const get = vi.fn(async (_url: string) => ({ plugins: [{ pin, descriptor: { name: 'Sine', parameters: [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5 }] } }] }));
  const api = { get, url: (value: string) => value } as unknown as UiApi;
  const view = render(<InstrumentPanel slug="x" doc={doc} revision={1} changedIds={new Set()} api={api} />);
  await waitFor(() => expect(get).toHaveBeenCalledWith('plugins/sine'));
  expect(get.mock.calls.every(([url]) => !String(url).startsWith('engines/wam'))).toBe(true);
  const key = screen.getByRole('button', { name: 'Play C3' });
  fireEvent.pointerDown(key); fireEvent.pointerUp(key);
  await waitFor(() => expect(schedule.mock.calls.filter(([event]) => event.type === 'wam-midi')).toHaveLength(2));
  expect(schedule.mock.calls.filter(([event]) => event.type === 'wam-midi').map(([event]) => event.data.bytes[0])).toEqual([0x90, 0x80]);
  const changed = structuredClone(doc); changed.instruments[0].plugin!.version = '2';
  view.rerender(<InstrumentPanel slug="x" doc={changed} revision={2} changedIds={new Set()} api={api} />);
  fireEvent.pointerDown(key); fireEvent.pointerUp(key);
  await waitFor(() => expect(vi.mocked(createBrowserWam)).toHaveBeenCalledTimes(4));
  expect(destroy).toHaveBeenCalledTimes(2);
  vi.mocked(createBrowserWam).mockRejectedValueOnce(new Error('processor failed'));
  const broken = structuredClone(changed); broken.instruments[0].plugin!.version = '3';
  view.rerender(<InstrumentPanel slug="x" doc={broken} revision={3} changedIds={new Set()} api={api} />);
  fireEvent.pointerDown(key);
  await waitFor(() => expect(screen.getByText('Audition unavailable: processor failed')).toBeTruthy());
});

it('releases a held WAM note on instrument switch and on teardown', async () => {
  vi.stubGlobal('AudioContext', FakeAudioContext);
  const pin = { id: 'sine', version: '1', sha256: 'a'.repeat(64) };
  const doc: ProjectDoc = { schema: 'aus.project/1', slug: 'x', title: 'X', revision: 1, sampleRate: 48000, tempo: { bpm: 120, sig: [4, 4] }, bars: 1, nextId: {}, samples: [], instruments: [{ id: 'ins1', name: 'Sine', engine: 'wam', plugin: pin, params: {}, version: 1 }, { id: 'ins2', name: 'Native', engine: 'fm', params: {}, version: 1 }], patterns: [], sections: [], lanes: [], clips: [] };
  const api = { get: async () => ({ plugins: [{ pin, descriptor: { name: 'Sine', parameters: [] } }] }), url: (value: string) => value } as unknown as UiApi;
  const view = render(<InstrumentPanel slug="x" doc={doc} revision={1} changedIds={new Set()} api={api} />);
  const key = screen.getByRole('button', { name: 'Play C3' });
  fireEvent.pointerDown(key);
  await waitFor(() => expect(schedule.mock.calls.filter(([e]) => e.type === 'wam-midi').length).toBe(1));
  act(() => useSelection.getState().set({ kind: 'item', targetId: 'ins2' }));
  fireEvent.pointerUp(key);
  await waitFor(() => expect(schedule.mock.calls.filter(([e]) => e.type === 'wam-midi').map(([e]) => e.data.bytes[0])).toEqual([0x90, 0x80]));
  act(() => useSelection.getState().set({ kind: 'item', targetId: 'ins1' }));
  fireEvent.pointerDown(key);
  await waitFor(() => expect(schedule.mock.calls.filter(([e]) => e.type === 'wam-midi').length).toBe(3));
  view.unmount();
  expect(schedule.mock.calls.filter(([e]) => e.type === 'wam-midi').map(([e]) => e.data.bytes[0])).toEqual([0x90, 0x80, 0x90, 0x80]);
  expect(destroy).toHaveBeenCalled();
});
