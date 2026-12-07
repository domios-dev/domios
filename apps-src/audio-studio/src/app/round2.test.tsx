// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import { AbSegment } from './AbSegment';
import { trackVocabulary } from './format';
import { SamplePanel } from '../domains/library/ui';
import { createFixtureDoc } from '../domains/arrange/test-helpers';
import { useSelection } from './selection';
import type { RenderManifest } from '../shared/contract';

const manifest = (revision: number) => ({ schema: 'aus.render/1', project: 'demo', revision, stems: [], path: `demo/${revision}/mix.wav`, durationSec: 1, sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1, renderedAt: '', sha256: 'a' }) as RenderManifest;
const ab = { enabled: false, active: 'A' as const, revA: null, revB: null };
afterEach(() => { cleanup(); localStorage.clear(); useSelection.getState().set(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete window.domios; });

it('shows only complete previous/latest A/B pairs and updates on a new render', () => {
  const props = { ab, playing: false, source: 'project' as const, currentRevision: 4, onPlaySide: vi.fn() };
  const { rerender } = render(<AbSegment {...props} manifests={[]} />);
  expect(screen.queryByTestId('ab-segment')).toBeNull();
  rerender(<AbSegment {...props} manifests={[manifest(1)]} />);
  expect(screen.queryByTestId('ab-segment')).toBeNull();
  rerender(<AbSegment {...props} manifests={[manifest(2), manifest(1)]} />);
  expect(screen.getByTestId('ab-side-a').textContent).toContain('rev 1');
  expect(screen.getByTestId('ab-side-b').textContent).toContain('rev 2');
  rerender(<AbSegment {...props} manifests={[manifest(3), manifest(2), manifest(1)]} />);
  expect(screen.getByTestId('ab-side-a').textContent).toContain('rev 2');
  expect(screen.getByTestId('ab-side-b').textContent).toContain('rev 3');
  rerender(<AbSegment {...props} manifests={[manifest(4), manifest(3), manifest(2), manifest(1)]} />);
  expect(screen.getByTestId('ab-side-a').textContent).toContain('rev 3');
  expect(screen.getByTestId('ab-side-b').textContent).toContain('rev 4');
});

it('shows linked Video Studio projects only when returned, and opens the linked project', async () => {
  const doc = createFixtureDoc();
  const openApp = vi.fn(); window.domios = { openApp };
  let links: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: 'demo', title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/video-links')) return Response.json({ links });
    if (url.endsWith('/renders')) return Response.json({ renders: [manifest(42)] });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'demo');
  localStorage.setItem('aus.visible-panels:demo', JSON.stringify({ right: true }));
  const first = render(<App />);
  await screen.findByText('Latest render rev 42 · mix.wav');
  expect(screen.queryByText(/Used in Video Studio/)).toBeNull();
  first.unmount();
  links = [{ videoProjectSlug: 'cut', videoProjectTitle: 'The Cut', revision: 41 }];
  render(<App />);
  await screen.findByText('Used in Video Studio: The Cut, rev 41');
  fireEvent.click(screen.getByRole('button', { name: 'Open in Video Studio' }));
  expect(openApp).toHaveBeenCalledWith('video-studio', { object: 'cut', handle: 'open_project', payload: { project: 'cut' } });
  act(() => useSelection.getState().set({ kind: 'item', targetId: 'lane1' }));
  expect(screen.queryByText(/Used in Video Studio/)).toBeNull();
  expect(screen.queryByText(/Latest render/)).toBeNull();
});

it.each([
  ['an unavailable result', () => Promise.resolve({ ok: false, error: 'app_not_available' })],
  ['a rejected call', () => Promise.reject(new Error('bridge failed'))],
])('replaces the Video Studio action with an inline message after %s', async (_label, openApp) => {
  const doc = createFixtureDoc();
  window.domios = { openApp };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/video-links')) return Response.json({ links: [{ videoProjectSlug: 'cut', videoProjectTitle: 'The Cut', revision: 41 }] });
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'demo');
  localStorage.setItem('aus.visible-panels:demo', JSON.stringify({ right: true }));
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open in Video Studio' }));
  expect(await screen.findByText("Video Studio isn't available here")).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Open in Video Studio' })).toBeNull();
});

it('remembers panels by project, opens on selection, and closes on Escape', async () => {
  const one = createFixtureDoc({ slug: 'one', title: 'One' });
  const two = createFixtureDoc({ slug: 'two', title: 'Two' });
  const handlers = new Map<string, (payload: unknown) => void>();
  window.domios = { onHandle(name, callback) { handlers.set(name, callback); return () => handlers.delete(name); } };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [one, two].map(({ slug, title, revision }) => ({ slug, title, revision })) });
    if (url.endsWith('/projects/one')) return Response.json(one);
    if (url.endsWith('/projects/two')) return Response.json(two);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'one');
  render(<App />);
  await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('One'));
  fireEvent.keyDown(window, { key: '1', altKey: true });
  expect(screen.getByRole('button', { name: 'Hide library · Alt+1' })).toBeTruthy();
  act(() => handlers.get('open_project')!({ project: 'two' }));
  await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Two'));
  expect(screen.getByRole('button', { name: 'Show library · Alt+1' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show inspector · Alt+2' }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Changes' }));
  act(() => useSelection.getState().set({ kind: 'item', targetId: 'lane1' }));
  expect(screen.getByRole('tab', { name: 'Inspector' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('button', { name: 'Hide inspector · Alt+2' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Hide editor · Alt+3' })).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByRole('button', { name: 'Show inspector · Alt+2' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show editor · Alt+3' })).toBeTruthy();
  act(() => handlers.get('open_project')!({ project: 'one' }));
  await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('One'));
  expect(screen.getByRole('button', { name: 'Hide library · Alt+1' })).toBeTruthy();
});

it('starts without status and reflects saves and newly rendered A/B revisions', async () => {
  class Events {
    static instances: Events[] = [];
    listeners = new Map<string, (event: MessageEvent) => void>();
    onopen = null; onmessage = null;
    constructor(_url: string) { Events.instances.push(this); }
    addEventListener(type: string, handler: (event: MessageEvent) => void) { this.listeners.set(type, handler); }
    removeEventListener(type: string) { this.listeners.delete(type); }
    close() {}
    send(type: string, event: unknown) { this.listeners.get(type)?.({ data: JSON.stringify(event) } as MessageEvent); }
  }
  vi.stubGlobal('EventSource', Events);
  const doc = createFixtureDoc();
  let revisions = [2, 1];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: revisions.map(manifest) });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'demo');
  render(<App />);
  await screen.findByTestId('ab-segment');
  expect(screen.queryByTestId('save-status')).toBeNull();
  act(() => Events.instances.forEach((source) => source.send('project_saved', { type: 'project_saved', project: 'demo', revision: 42 })));
  expect(screen.getByTestId('save-status').textContent).toBe('Saved');
  expect(screen.getByTestId('save-status').getAttribute('title')).toBe('Saved as revision 42');
  revisions = [3, 2, 1];
  act(() => Events.instances.forEach((source) => source.send('render_done', { type: 'render_done', project: 'demo', revision: 43 })));
  await waitFor(() => expect(screen.getByTestId('ab-side-b').textContent).toContain('rev 3'));
  expect(screen.getByTestId('ab-side-a').textContent).toContain('rev 2');
});

it('offers one retry and collapsed details when monitor preparation fails', async () => {
  const doc = createFixtureDoc();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    if (url.endsWith('/render') && init?.method === 'POST') return Response.json({ message: 'Disk full' }, { status: 500 });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'demo');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Mute Bass' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain("Couldn't prepare playback audio.");
  expect(alert.querySelectorAll('button')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Render' })).toBeNull();
  expect(alert.querySelector('details')?.open).toBe(false);
  expect(alert.textContent).toContain('Disk full');
});


it('keeps the sample editor mounted when the first sample arrives', () => {
  const full = createFixtureDoc();
  const empty = { ...full, samples: [] };
  const api = { url: (value: string) => value, get: vi.fn().mockRejectedValue(new Error('not found')), getText: vi.fn(), post: vi.fn(), ops: vi.fn() } as any;
  const { rerender } = render(<SamplePanel slug="demo" doc={empty} revision={1} changedIds={new Set()} api={api} />);
  expect(screen.getByText('No sample selected')).toBeTruthy();
  rerender(<SamplePanel slug="demo" doc={full} revision={2} changedIds={new Set()} api={api} />);
  expect(screen.getByRole('region', { name: 'Sample drum_loop.wav' })).toBeTruthy();
});

it('uses Track vocabulary for historical owner-facing summaries without changing IDs', () => {
  expect(trackVocabulary('Added Tone lane and 2 lanes on lane1')).toBe('Added Tone track and 2 tracks on lane1');
});

it('does not show a previous project monitor failure after switching projects', async () => {
  const one = createFixtureDoc({ slug: 'one', title: 'One' });
  const two = createFixtureDoc({ slug: 'two', title: 'Two' });
  const handlers = new Map<string, (payload: unknown) => void>();
  window.domios = { onHandle(name, callback) { handlers.set(name, callback); return () => handlers.delete(name); } };
  let rejectRender!: (error: Error) => void;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [one, two].map(({ slug, title, revision }) => ({ slug, title, revision })) });
    if (url.endsWith('/projects/one')) return Response.json(one);
    if (url.endsWith('/projects/two')) return Response.json(two);
    if (url.endsWith('/renders')) return Response.json({ renders: [] });
    if (url.endsWith('/projects/one/render') && init?.method === 'POST') return new Promise<Response>((_, reject) => { rejectRender = reject; });
    return Response.json({});
  });
  localStorage.setItem('aus.active-project', 'one');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Mute Bass' }));
  await waitFor(() => expect(rejectRender).toBeTypeOf('function'));
  act(() => handlers.get('open_project')!({ project: 'two' }));
  await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Two'));
  await act(async () => rejectRender(new Error('old monitor failure')));
  expect(screen.queryByText(/Couldn't prepare playback audio/)).toBeNull();
});
