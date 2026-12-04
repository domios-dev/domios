// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectDoc, UiApi } from '../shared/contract';
import { App, computeArrangerDefaultHeightPx, deriveSaveStatusFromInfo } from './App';
import { apiUrl, createUiApi } from './api';
import { ExportSheet } from './ExportSheet';
import { useSelection } from './selection';
import { WebAudioEngine, type AudioBufferLike, type AudioBufferSourceNodeLike, type AudioContextLike, type AudioStreamElementLike, type GainNodeLike } from './transport/audio-engine';
import { useListeningStore } from './transport/listening-store';
import arrangeUiModule from '../domains/arrange/ui';
import libraryUiModule, { LibraryPanel, SamplePanel, useLibraryView } from '../domains/library/ui';

function makeFixtureDoc(slug: string, title: string): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug,
    title,
    revision: 3,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 16,
    nextId: { smp: 1, slc: 2, ins: 1, pat: 1 },
    samples: [
      {
        id: 'smp1',
        name: 'Breakbeat loop',
        file: 'media/1234567890ab.wav',
        sha256: 'a'.repeat(64),
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 2,
        trim: { startSec: 0.0, endSec: 2.0 },
        loop: { startSec: 0.5, endSec: 1.5 },
        slices: [
          { id: 'slc1', name: 'Kick', startSec: 0.0, endSec: 0.5 },
          { id: 'slc2', name: 'Snare', startSec: 0.5, endSec: 1.0 },
        ],
        tags: ['drums'],
      },
    ],
    instruments: [
      {
        id: 'ins1',
        name: 'Warm bass',
        engine: 'subtractive',
        params: {},
        version: 1,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Main groove',
        instrumentId: 'ins1',
        lengthBeats: 4,
        notes: [],
      },
    ],
    sections: [],
    lanes: [],
    clips: [],

  };
}

function getAccessibleName(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria.trim();
  const text = el.textContent;
  return text ? text.trim() : '';
}

beforeEach(() => {
  localStorage.clear();
  useSelection.getState().set(null);
  useLibraryView.getState().selectSample(null);
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { domios?: unknown }).domios;
});

describe('Library and Sample panels accessibility and selection', () => {
  it('renders every sample row, slice marker, and loop region with data-agent-id and an accessible name', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    const mockApi: UiApi = {
      url: apiUrl,
      get: vi.fn(async (p: string) => {
        if (p.includes('/peaks')) return { peaks: [[-0.5, 0.5], [-0.3, 0.4]] };
        if (p.includes('/transients')) return { onsets: [0, 0.5, 1.0, 1.5] };
        return {};
      }) as UiApi['get'],
      getText: vi.fn(async () => ''),
      post: vi.fn(async () => ({})) as UiApi['post'],
      ops: vi.fn(async () => ({
        revision: 4,
        entryId: 'e4',
        applied: 1,
        dryRun: false,
        diff: { added: [], updated: [], removed: [] },
        summary: '',
        newIds: {},
      })),
    };

    const props = {
      slug: 'demo',
      doc,
      revision: doc.revision,
      changedIds: new Set<string>(),
      api: mockApi,
    };

    const { container } = render(
      <div>
        <LibraryPanel {...props} />
        <SamplePanel {...props} />
      </div>,
    );

    // Sample row
    const sampleEl = container.querySelector('[data-agent-id="sample:smp1"]');
    expect(sampleEl).not.toBeNull();
    expect(getAccessibleName(sampleEl!)).toContain('Breakbeat loop');

    // Slice markers
    const slc1 = container.querySelector('[data-agent-id="slc1"]');
    const slc2 = container.querySelector('[data-agent-id="slc2"]');
    expect(slc1).not.toBeNull();
    expect(slc2).not.toBeNull();
    expect(getAccessibleName(slc1!)).toContain('Kick');
    expect(getAccessibleName(slc2!)).toContain('Snare');

    // Loop region
    const loopEl = container.querySelector('[data-agent-id="smp1:loop"]');
    expect(loopEl).not.toBeNull();
    expect(getAccessibleName(loopEl!)).toContain('Loop region');

    // Instrument and pattern rows also carry data-agent-id and accessible names
    const ins1 = container.querySelector('[data-agent-id="instrument:ins1"]');
    const pat1 = container.querySelector('[data-agent-id="pattern:pat1"]');
    expect(ins1).not.toBeNull();
    expect(getAccessibleName(ins1!)).toContain('Warm bass');
    expect(pat1).not.toBeNull();
    expect(getAccessibleName(pat1!)).toContain('Main groove');

    // Clicking a slice marker updates useSelection to sample_range
    fireEvent.click(slc2!);
    expect(useSelection.getState().selection).toEqual({
      kind: 'sample_range',
      sampleId: 'smp1',
      startSec: 0.5,
      endSec: 1.0,
    });
  });

  it('uses relative ./api/ URLs and sends owner actor in UiApi.ops', async () => {
    expect(apiUrl('projects/demo')).toBe('./api/projects/demo');
    expect(apiUrl('/projects/demo')).toBe('./api/projects/demo');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          revision: 4,
          entryId: 'e4',
          applied: 1,
          dryRun: false,
          diff: { added: [], updated: [], removed: [] },
          summary: 'ok',
          newIds: {},
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const api = createUiApi(() => 'demo', () => 3);
    await api.ops([{ op: 'sample.add', name: 'x' }]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe('./api/projects/demo/ops');
    const body = JSON.parse(String(init?.body));
    expect(body.actor).toEqual({ kind: 'owner' });
    expect(body.expectedRevision).toBe(3);
  });
});

describe('App shell open_project handle and URL query parameters', () => {
  beforeEach(() => { for (const slug of ['alpha', 'beta', 'demo']) localStorage.setItem(`aus.visible-panels:${slug}`, JSON.stringify({ left: true, bottom: true, right: false })); });
  function setupMockFetch(docs: Record<string, ProjectDoc>, lastProject: string | null = null, pendingState?: Promise<string | null>) {
    const projectList = Object.values(docs).map((d) => ({
      slug: d.slug,
      title: d.title,
      revision: d.revision,
    }));

    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/ui-state')) return new Response(JSON.stringify(init?.method === 'PUT' ? JSON.parse(String(init.body)) : { lastProject: pendingState ? await pendingState : lastProject }), { status: 200 });
      if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
        return new Response(JSON.stringify({ projects: projectList }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      for (const [slug, doc] of Object.entries(docs)) {
        if (url.includes(`projects/${slug}/mix.wav`)) {
          return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
        }
        if (url.includes(`projects/${slug}/samples/`) && url.includes('/peaks')) {
          return new Response(JSON.stringify({ peaks: [[-0.2, 0.2]] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes(`projects/${slug}/samples/`) && url.includes('/transients')) {
          return new Response(JSON.stringify({ onsets: [0, 0.5] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith(`projects/${slug}`)) {
          return new Response(JSON.stringify(doc), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    });
  }

  it('keeps the loading view until the server project is restored', async () => {
    let resolveState!: (project: string | null) => void;
    const pendingState = new Promise<string | null>((resolve) => { resolveState = resolve; });
    setupMockFetch({ beta: makeFixtureDoc('beta', 'Beta') }, null, pendingState);
    render(<App panels={[]} />);
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    await screen.findByRole('option', { name: /Beta/ });
    expect(screen.getByText('Loading project…')).toBeTruthy();
    expect(screen.queryByText('Select a project to begin')).toBeNull();
    expect(screen.queryByText('No projects yet')).toBeNull();
    await act(async () => { resolveState('beta'); });
    await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Beta'));
  });

  it('restores server state and persists a subsequent handle switch', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    const fetchSpy = setupMockFetch({ alpha, beta }, 'beta');
    const handlers = new Map<string, (payload: unknown) => void>();
    window.domios = { onHandle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); } };
    render(<App panels={[]} />);
    await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Beta'));
    act(() => handlers.get('open_project')!({ project: 'alpha' }));
    await waitFor(() => expect(fetchSpy.mock.calls.some(([url, init]) => String(url).endsWith('/api/ui-state') && init?.method === 'PUT' && JSON.parse(String(init.body)).lastProject === 'alpha')).toBe(true));
  });

  it('does not access last-project state in an embed', async () => {
    const fetchSpy = setupMockFetch({ beta: makeFixtureDoc('beta', 'Beta') }, 'beta');
    localStorage.setItem('aus.active-project', 'alpha');
    window.domios = { isEmbed: true };
    render(<App panels={[]} />);
    await waitFor(() => expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/api/projects'))).toBe(true));
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/api/ui-state'))).toBe(false);
    expect(localStorage.getItem('aus.active-project')).toBe('alpha');
    expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('No project');
  });

  it('switches project and marks target element when open_project handle receives { project, target }', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    beta.samples[0].id = 'smp2';
    beta.samples[0].name = 'Beta Bass Loop';
    setupMockFetch({ alpha, beta });
    localStorage.setItem('aus.active-project', 'alpha');

    const handlers = new Map<string, (payload: unknown) => void>();
    const readySpy = vi.fn();
    window.domios = {
      ready: readySpy,
      onHandle(name, fn) {
        handlers.set(name, fn);
        return () => handlers.delete(name);
      },
    };

    const { container } = render(<App panels={libraryUiModule.panels} />);

    expect(readySpy).toHaveBeenCalledTimes(1);

    // Initially loads alpha
    await waitFor(() => {
      expect(container.querySelector('[data-agent-id="sample:smp1"]')).not.toBeNull();
    });

    expect(screen.queryByText(/Not rendered yet/)).toBeNull();

    // Post { project: 'beta', target: 'smp2' } to open_project handle
    const openHandler = handlers.get('open_project');
    expect(openHandler).toBeDefined();
    openHandler!({ project: 'beta', target: 'smp2' });

    await waitFor(() => {
      const targetEl = container.querySelector('[data-agent-id="sample:smp2"]');
      expect(targetEl).not.toBeNull();
      expect(targetEl!.getAttribute('data-aus-target')).toBe('true');
    });
  });

  it('defers controller project switches while the owner is playing and exposes Switch after pause', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    beta.samples[0].id = 'smp2';
    const fake = createAppFakeEngine({
      './api/projects/alpha/mix.wav?rev=3': 3200,
      './api/projects/beta/mix.wav?rev=3': 3200,
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/projects') || url.endsWith('./api/projects')) {
        return new Response(JSON.stringify({ projects: [alpha, beta].map((d) => ({ slug: d.slug, title: d.title, revision: d.revision })) }), { status: 200 });
      }
      if (url.endsWith('projects/alpha') || url.endsWith('projects/beta')) {
        return new Response(JSON.stringify(url.endsWith('projects/alpha') ? alpha : beta), { status: 200 });
      }
      if (url.endsWith('/renders')) return new Response(JSON.stringify({ renders: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });
    localStorage.setItem('aus.active-project', 'alpha');
    const handlers = new Map<string, (payload: unknown) => void>();
    window.domios = { onHandle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); } };

    const { container } = render(<App panels={libraryUiModule.panels} audioEngine={fake.engine} />);
    await waitFor(() => expect(container.querySelector('[data-agent-id="sample:smp1"]')).not.toBeNull());
    await waitFor(() => expect(fake.engine.hasPreparedStream('./api/projects/alpha/mix.wav?rev=3')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(fake.streamStarts).toHaveLength(1));
    act(() => handlers.get('open_project')!({ project: 'beta', target: 'smp2' }));

    const pending = screen.getByRole('button', { name: 'Agent opened Beta · Switch' }) as HTMLButtonElement;
    expect(pending.disabled).toBe(true);
    expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Alpha');

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(pending.disabled).toBe(false);
    fireEvent.click(pending);
    await waitFor(() => expect(container.querySelector('[data-agent-id="sample:smp2"]')).not.toBeNull());
    expect(localStorage.getItem('aus.active-project')).toBe('beta');
  });

  it('reads ?project=&target= URL params on initial load', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    beta.samples[0].id = 'smp9';
    beta.samples[0].name = 'Target Loop';
    setupMockFetch({ alpha, beta });

    window.history.replaceState({}, '', '/?project=beta&target=smp9');

    const { container } = render(<App panels={libraryUiModule.panels} />);

    await waitFor(() => {
      const targetEl = container.querySelector('[data-agent-id="sample:smp9"]');
      expect(targetEl).not.toBeNull();
      expect(targetEl!.getAttribute('data-aus-target')).toBe('true');
    });
  });

  it('gives the startup URL priority over stored projects', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    setupMockFetch({ alpha, beta }, 'alpha');
    localStorage.setItem('aus.active-project', 'alpha');
    window.history.replaceState({}, '', '/?project=beta');

    const { container } = render(<App panels={libraryUiModule.panels} />);

    await waitFor(() => expect(container.querySelector('[data-agent-id="sample:smp1"]')).not.toBeNull());
    await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Beta'));
    await waitFor(() => expect(localStorage.getItem('aus.active-project')).toBe('beta'));
  });

  it('does not select the API list first project as an implicit owner choice', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    const fetchSpy = setupMockFetch({ alpha, beta });

    render(<App panels={libraryUiModule.panels} />);

    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    await waitFor(() => expect(screen.getByRole('option', { name: /Alpha/ })).toBeTruthy());
    expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('No project');
    expect(fetchSpy).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    expect(localStorage.getItem('aus.active-project')).toBeNull();
  });

  it('ignores a project-switch SSE event while retaining the active project', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    beta.samples[0].id = 'smp2';
    setupMockFetch({ alpha, beta });
    localStorage.setItem('aus.active-project', 'alpha');

    class FakeEventSource {
      static latest: FakeEventSource;
      listeners = new Map<string, (event: MessageEvent) => void>();
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(_url: string) { FakeEventSource.latest = this; }
      addEventListener(type: string, callback: EventListenerOrEventListenerObject) {
        this.listeners.set(type, callback as (event: MessageEvent) => void);
      }
      removeEventListener(type: string) { this.listeners.delete(type); }
      close() {}
      dispatch(type: string, data: unknown) {
        this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent);
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    const { container } = render(<App panels={libraryUiModule.panels} />);
    await waitFor(() => expect(container.querySelector('[data-agent-id="sample:smp1"]')).not.toBeNull());
    FakeEventSource.latest.dispatch('open_project', { type: 'open_project', project: 'beta' });
    FakeEventSource.latest.dispatch('ops_applied', {
      type: 'ops_applied',
      project: 'beta',
      revision: 4,
      entryId: 'other-project-change',
      actor: { kind: 'agent', label: 'Agent' },
      diff: { added: [], updated: [], removed: [] },
      summary: 'Updated another project',
    });

    expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Alpha');
    expect(container.querySelector('[data-agent-id="sample:smp2"]')).toBeNull();
    expect(localStorage.getItem('aus.active-project')).toBe('alpha');
  });

  it('applies consecutive event patches without fetching the project or list', async () => {
    const demo = makeFixtureDoc('demo', 'Before');
    const fetchSpy = setupMockFetch({ demo });
    localStorage.setItem('aus.active-project', 'demo');
    class FakeEventSource {
      static latest: FakeEventSource;
      listeners = new Map<string, (event: MessageEvent) => void>();
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(_url: string) { FakeEventSource.latest = this; }
      addEventListener(type: string, callback: EventListenerOrEventListenerObject) { this.listeners.set(type, callback as (event: MessageEvent) => void); }
      removeEventListener(type: string) { this.listeners.delete(type); }
      close() {}
      dispatch(data: unknown) { this.listeners.get('ops_applied')?.({ data: JSON.stringify(data) } as MessageEvent); }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    render(<App panels={libraryUiModule.panels} />);
    await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Before'));
    await act(async () => { await Promise.resolve(); });
    fetchSpy.mockClear();
    const event = { type: 'ops_applied', project: 'demo', revision: 4, entryId: 'e4', actor: { kind: 'agent' },
      diff: { added: [], updated: [], removed: [] }, title: 'After', patches: [{ op: 'replace', path: ['title'], value: 'After' }] };
    await act(async () => { FakeEventSource.latest.dispatch(event); });
    await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('After'));
    const urls = fetchSpy.mock.calls.map(([input]) => String(input));
    expect(urls.filter((url) => /\/api\/projects(?:\/demo)?$/.test(url))).toHaveLength(0);
    fetchSpy.mockClear();
    await act(async () => { FakeEventSource.latest.dispatch({ ...event, revision: 6, entryId: 'e6' }); });
    await waitFor(() => {
      const gapUrls = fetchSpy.mock.calls.map(([input]) => String(input));
      expect(gapUrls.filter((url) => /\/api\/projects(?:\/demo)?$/.test(url))).toHaveLength(2);
    });
  });

  it('shows empty state and "No project" transport label when zero projects exist', async () => {
    setupMockFetch({});

    render(<App panels={libraryUiModule.panels} />);

    await waitFor(() => {
      expect(screen.getByText('No projects yet')).toBeTruthy();
    });
    expect(screen.getByText('Ask an agent: aus project new <name>')).toBeTruthy();
    expect(screen.getByText('No project')).toBeTruthy();
    expect(screen.queryByText('Could not open project')).toBeNull();
    expect(screen.queryByText(/Not rendered yet/)).toBeNull();
  });

  it('hydrates the top-bar save/render status badge from /api/projects/:slug/info', async () => {
    const demo = makeFixtureDoc('demo', 'Demo track');
    demo.revision = 17;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/projects') || url.endsWith('./api/projects')) {
        return new Response(
          JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo track', revision: 17 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('projects/demo')) {
        return new Response(JSON.stringify(demo), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('projects/demo/info')) {
        return new Response(
          JSON.stringify({
            project: 'demo',
            revision: 17,
            lastSavedRevision: 17,
            renderStatus: 'current',
            latestRender: { revision: 17 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('projects/demo/mix.wav')) {
        return new Response(null, { status: 200 });
      }
      if (url.includes('/peaks')) {
        return new Response(JSON.stringify({ peaks: [[-0.2, 0.2]] }), { status: 200 });
      }
      if (url.includes('/transients')) {
        return new Response(JSON.stringify({ onsets: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    });

    localStorage.setItem('aus.active-project', 'demo');

    render(<App panels={libraryUiModule.panels} />);

    await waitFor(() => {
      expect(screen.getByText('Saved · rev 17')).toBeTruthy();
    });

    expect(deriveSaveStatusFromInfo({ revision: 17, lastSavedRevision: 17, renderStatus: 'rendering' }, 17)).toEqual({
      kind: 'rendering',
      label: 'Rendering…',
      revision: 17,
    });
    expect(deriveSaveStatusFromInfo({ revision: 18, lastSavedRevision: 17, renderStatus: 'stale' }, 18)).toEqual({
      kind: 'idle',
      label: '',
      revision: 18,
    });
    expect(deriveSaveStatusFromInfo({ revision: 17, lastSavedRevision: 17, renderStatus: 'none' }, 17)).toEqual({
      kind: 'saved',
      label: 'Saved · rev 17',
      revision: 17,
    });
  });
});

function createAppFakeEngine(
  urlSizes: Record<string, number>,
  options: { decode?: (buf: ArrayBuffer) => Promise<AudioBufferLike>; initialState?: 'running' | 'suspended' } = {},
) {
  let currentTime = 0.5;
  const starts: Array<{ when?: number; offset?: number; loop: boolean; loopStart: number; loopEnd: number }> = [];
  const streamStarts: Array<{ url: string; offset: number; loop: boolean; at: number }> = [];
  const gains: GainNodeLike[] = [];
  const stops: Array<{ when?: number }> = [];
  const fetched: string[] = [];

  let contextState = options.initialState ?? 'running';
  const resumeCalls = vi.fn(async () => { contextState = 'running'; });
  const ctx: AudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    get state() { return contextState; },
    destination: {},
    async resume() { await resumeCalls(); },
    async decodeAudioData(buf: ArrayBuffer): Promise<AudioBufferLike> {
      if (options.decode) return options.decode(buf);
      const duration = Math.max(1, buf.byteLength / 100);
      return { duration, sampleRate: 48000, numberOfChannels: 2, length: Math.round(duration * 48000) };
    },
    createBufferSource(): AudioBufferSourceNodeLike {
      const node: AudioBufferSourceNodeLike = {
        buffer: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        onended: null,
        connect() {},
        start(when, offset) {
          starts.push({ when, offset, loop: node.loop, loopStart: node.loopStart, loopEnd: node.loopEnd });
        },
        stop(when) {
          stops.push({ when });
        },
      };
      return node;
    },
    createGain() {
      let value = 1;
      const gain: GainNodeLike = {
        gain: {
          get value() { return value; },
          set value(next: number) { value = next; },
          setValueAtTime(next: number) { value = next; },
        },
        connect() {},
      };
      gains.push(gain);
      return gain;
    },
  };

  const streams = new Map<string, AudioStreamElementLike>();
  const createStream = (): AudioStreamElementLike => {
    let src = '';
    let currentTime = 0;
    const media: AudioStreamElementLike = {
      get src() { return src; },
      set src(value: string) { src = value; },
      preload: 'auto',
      get currentTime() { return currentTime; },
      set currentTime(value: number) { currentTime = value; },
      duration: 120,
      volume: 1,
      loop: false,
      onended: null,
      ontimeupdate: null,
      async play() { streamStarts.push({ url: src, offset: currentTime, loop: Boolean(media.ontimeupdate), at: performance.now() }); },
      pause() {},
      load() {},
    };
    streams.set(src, media);
    return media;
  };

  const engine = new WebAudioEngine({
    createAudioContext: () => ctx,
    createAudioStreamElement: createStream,
    fetcher: async (url) => {
      fetched.push(url);
      const sz = urlSizes[url];
      if (sz === undefined) {
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      }
      return { ok: true, status: 200, async arrayBuffer() { return new ArrayBuffer(sz); } };
    },
    scheduleAheadSec: 0.005,
  });

  return {
    engine,
    starts,
    streamStarts,
    gains,
    stops,
    fetched,
    resumeCalls,
    setTime(t: number) {
      currentTime = t;
    },
  };
}

describe('Transport keyboard shortcuts, readout, Keyboard sheet, cue chip, A/B and approve', () => {
  it('mutes a lane from the UI by removing that lane from the playing stem mix', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    doc.lanes = [
      { id: 'lane1', name: 'Bass', kind: 'instrument', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'bass' },
      { id: 'lane2', name: 'Drums', kind: 'audio', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'drums' },
    ];
    const mixUrl = './api/projects/demo/renders/3/mix.wav';
    const bassUrl = './api/projects/demo/renders/3/stems/bass.wav';
    const drumsUrl = './api/projects/demo/renders/3/stems/drums.wav';
    const fake = createAppFakeEngine({ [mixUrl]: 3200, [bassUrl]: 800, [drumsUrl]: 800 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/projects') || url.endsWith('./api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 3 }] }), { status: 200 });
      }
      if (url.endsWith('projects/demo')) return new Response(JSON.stringify(doc), { status: 200 });
      if (url.endsWith('projects/demo/renders')) {
        return new Response(JSON.stringify({ renders: [{ revision: 3, stems: [
          { name: 'bass', lane: 'lane1' }, { name: 'drums', lane: 'lane2' },
        ] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    localStorage.setItem('aus.active-project', 'demo');

    render(<App panels={[...libraryUiModule.panels, ...arrangeUiModule.panels]} audioEngine={fake.engine} />);
    await screen.findByRole('button', { name: 'Mute Bass' });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(fake.engine.isPlaying()).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Mute Bass' }));
    await waitFor(() => expect(fake.gains).toHaveLength(3));

    expect(useListeningStore.getState().monitor).toEqual({ solo: [], mute: ['lane1'] });
    expect(fake.engine.getMode()).toBe('stems');
    expect(fake.gains[1].gain.value).toBe(0);
    expect(fake.gains[2].gain.value).toBe(1);
  });

  it('selects a project and plays immediately while its render decode is still resolving', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha');
    const beta = makeFixtureDoc('beta', 'Beta');
    const betaMix = './api/projects/beta/mix.wav?rev=3';
    const betaRenderMix = './api/projects/beta/renders/3/mix.wav';
    let resolveDecode!: (buffer: AudioBufferLike) => void;
    const fake = createAppFakeEngine(
      { [betaRenderMix]: 35 * 1024 * 1024 },
      {
        initialState: 'suspended',
        decode: async () => new Promise<AudioBufferLike>((resolve) => { resolveDecode = resolve; }),
      },
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/projects') || url.endsWith('./api/projects')) {
        return new Response(JSON.stringify({ projects: [alpha, beta].map((d) => ({ slug: d.slug, title: d.title, revision: d.revision })) }), { status: 200 });
      }
      if (url.endsWith('projects/alpha') || url.endsWith('projects/beta')) {
        const doc = url.endsWith('projects/alpha') ? alpha : beta;
        return new Response(JSON.stringify(doc), { status: 200 });
      }
      if (url.endsWith('projects/beta/renders')) {
        return new Response(JSON.stringify({ renders: [{ revision: 3, stems: [] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    localStorage.setItem('aus.active-project', 'alpha');

    render(<App panels={libraryUiModule.panels} audioEngine={fake.engine} />);
    await waitFor(() => expect(screen.getByTestId('project-switcher-trigger').textContent).toContain('Alpha'));
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    fireEvent.click(screen.getByRole('option', { name: /Beta/ }));
    await waitFor(() => expect(fake.engine.hasPreparedStream(betaRenderMix)).toBe(true));
    const pendingDecode = fake.engine.preload(betaRenderMix);
    await waitFor(() => expect(resolveDecode).toBeTypeOf('function'));
    let decodeCompletedAt = 0;
    const simulatedDecodeLatency = 300;
    setTimeout(() => {
      resolveDecode({ duration: 120, sampleRate: 48000, numberOfChannels: 2, length: 5760000 });
      decodeCompletedAt = performance.now();
    }, simulatedDecodeLatency);
    const pressedAt = performance.now();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(await screen.findByRole('button', { name: 'Loading' })).toBeTruthy();
    expect(fake.starts).toHaveLength(0);
    expect(fake.resumeCalls).toHaveBeenCalled();

    await waitFor(() => expect(fake.streamStarts).toHaveLength(1));
    const pressToAudibleMs = fake.streamStarts[0].at - pressedAt;
    expect(pressToAudibleMs).toBeLessThan(150);
    expect(decodeCompletedAt).toBe(0);
    await pendingDecode;
    expect(decodeCompletedAt).toBeGreaterThan(pressedAt);
  });

  it('handles CONTRACT §14.7 keyboard shortcuts, ignores text fields, updates bar:beat + m:ss.mmm + loop readout, and opens Keyboard sheet', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    doc.lanes = [
      { id: 'lane1', name: 'Bass', kind: 'instrument', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'bass' },
    ];
    doc.sections = [
      { id: 'sec1', name: 'Intro', startBeat: 0, endBeat: 16 },
      { id: 'sec2', name: 'Main', startBeat: 16, endBeat: 32 },
    ];

    const mixUrl = './api/projects/demo/mix.wav?rev=3';
    const fake = createAppFakeEngine({
      [mixUrl]: 3200,
      './api/projects/demo/renders/3/mix.wav': 3200,
      './api/projects/demo/renders/2/mix.wav': 3200,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/projects') || url.endsWith('./api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 3 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('projects/demo/renders')) {
        return new Response(
          JSON.stringify({
            renders: [
              { schema: 'aus.render/1', project: 'demo', revision: 3, path: 'demo/3/mix.wav', durationSec: 32, sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1, stems: [{ name: 'bass', lane: 'lane1', path: 'demo/3/stems/bass.wav' }], renderedAt: '', sha256: 'a' },
              { schema: 'aus.render/1', project: 'demo', revision: 2, path: 'demo/2/mix.wav', durationSec: 32, sampleRate: 48000, bitDepth: 24, loudnessLufs: -15, peakDbfs: -2, stems: [{ name: 'bass', lane: 'lane1', path: 'demo/2/stems/bass.wav' }], renderedAt: '', sha256: 'b' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('projects/demo')) {
        return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    localStorage.setItem('aus.active-project', 'demo');

    render(<App panels={libraryUiModule.panels} audioEngine={fake.engine} />);

    // Wait for mix to be decoded ahead of Play
    await waitFor(() => {
      expect(fake.engine.hasPreparedStream(mixUrl)).toBe(true);
    });

    // Initial readout shows 1.1.00 and 0:00.000
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('1.1.00');
    expect(screen.getByTestId('readout-timecode').textContent).toBe('0:00.000');

    // ArrowRight moves 1 bar (4 beats -> bar 2.1.00, 2.000s at 120 bpm)
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('2.1.00');
    expect(screen.getByTestId('readout-timecode').textContent).toBe('0:02.000');

    // Shift+ArrowRight moves 1 beat (beat 5 -> bar 2.2.00, 2.500s)
    fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true });
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('2.2.00');
    expect(screen.getByTestId('readout-timecode').textContent).toBe('0:02.500');

    // [ sets loop start at 2.2.00, ArrowRight -> 3.2.00, ] sets loop end at 3.2.00 -> "Loop · bars 2–3" (Loop in sans, value in mono)
    fireEvent.keyDown(window, { key: '[' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: ']' });
    const loopReadout = screen.getByTestId('transport-loop-readout');
    expect(loopReadout.textContent).toBe('Loop · bars 2–3');
    expect(loopReadout.className).not.toContain('aus-mono');
    expect(screen.getByTestId('transport-loop-label').className).not.toContain('aus-mono');
    expect(screen.getByTestId('transport-loop-value').className).toContain('aus-mono');

    // Space toggles play (schedules start within <=10ms) and exposes playing state
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    await waitFor(() => {
      expect(fake.starts.length).toBeGreaterThanOrEqual(1);
    });
    expect(fake.starts[0].loop).toBe(true);
    expect(useListeningStore.getState().playing).toBe(true);

    // Enter stops and returns to loop start (2.2.00)
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('2.2.00');
    expect(useListeningStore.getState().playing).toBe(false);

    // L toggles loop off
    fireEvent.keyDown(window, { key: 'l' });
    expect(screen.queryByTestId('transport-loop-readout')).toBeNull();

    // Home -> 1.1.00, End -> 17.1.00 (64 beats)
    fireEvent.keyDown(window, { key: 'End' });
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('17.1.00');
    fireEvent.keyDown(window, { key: 'Home' });
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('1.1.00');

    // S and M toggle monitor solo/mute on focused lane (local only)
    fireEvent.keyDown(window, { key: 's' });
    expect(useListeningStore.getState().monitor.solo).toEqual(['lane1']);
    fireEvent.keyDown(window, { key: 'm' });
    expect(useListeningStore.getState().monitor.mute).toEqual(['lane1']);

    // B toggles A/B comparison side
    fireEvent.keyDown(window, { key: 'b' });
    expect(useListeningStore.getState().ab.enabled).toBe(true);
    expect(useListeningStore.getState().ab.active).toBe('B');

    // Esc clears selection when sheet is closed
    useSelection.getState().set({ kind: 'item', targetId: 'smp1' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useSelection.getState().selection).toBeNull();

    // Shortcuts are IGNORED inside a textarea or input
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    input.focus();
    const startsBefore = fake.streamStarts.length;
    fireEvent.keyDown(input, { key: ' ', code: 'Space' });
    fireEvent.keyDown(input, { key: '?' });
    expect(fake.streamStarts.length).toBe(startsBefore);
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    input.remove();
  });

  it('shows a dismissible Agent cue chip without auto-playing or moving the playhead', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    const mixUrl = './api/projects/demo/mix.wav?rev=3';
    const fake = createAppFakeEngine({ [mixUrl]: 3200 });

    const handlers = new Map<string, (payload: unknown) => void>();
    const actionSpy = vi.fn();
    window.domios = {
      action: actionSpy,
      onHandle(name, fn) {
        handlers.set(name, fn);
        return () => handlers.delete(name);
      },
    };

    const postBodies: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === 'POST') {
        postBodies.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
        return new Response(JSON.stringify({ pins: [{ revision: 3, by: 'owner' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/projects') || url.endsWith('./api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 3 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('projects/demo')) {
        return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ renders: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    localStorage.setItem('aus.active-project', 'demo');

    render(<App panels={libraryUiModule.panels} audioEngine={fake.engine} />);
    await waitFor(() => expect(fake.engine.hasPreparedStream(mixUrl)).toBe(true));

    // Deliver cue handle payload: bars 5..9 (beats 16..32), loop: true
    const cueHandler = handlers.get('cue');
    expect(cueHandler).toBeDefined();
    cueHandler!({ startBeat: 16, endBeat: 32, loop: true, note: 'Check bass transition' });

    const chip = await screen.findByTestId('agent-cue-chip');
    expect(chip.textContent).toContain('bars 5–8');
    expect(chip.textContent).toContain('Check bass transition');

    // NEVER auto-plays and NEVER moves the playhead!
    expect(fake.starts).toHaveLength(0);
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('1.1.00');

    // Clicking Play on the cue chip seeks, sets loop, and plays
    fireEvent.click(screen.getByRole('button', { name: 'Play agent cue' }));
    await waitFor(() => expect(fake.streamStarts).toHaveLength(1));
    expect(screen.getByTestId('readout-bar-beat').textContent).toBe('5.1.00');
    expect(screen.getByTestId('transport-loop-readout').textContent).toBe('Loop · bars 5–8');

    // Dismiss removes chip
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss agent cue' }));
    expect(screen.queryByTestId('agent-cue-chip')).toBeNull();

    expect(screen.queryByRole('button', { name: 'Approve this revision' })).toBeNull();

  });
});

describe('Shell family alignment (items 1, 3, 9, 11, 15, 16, 17, 18)', () => {
  it('renders a single non-wrapping 40px top bar in VS order with no brand title, rev shown once in status, popover switcher, and Export as sole filled primary', async () => {
    const alpha = makeFixtureDoc('alpha', 'Alpha Groove');
    alpha.revision = 29;
    alpha.clips = [{ id: 'clip1', laneId: 'lane1', startBeat: 0, lengthBeats: 4, offsetBeats: 0, loop: false, gainDb: 0, source: { kind: 'pattern', patternId: 'pat1' } }];
    alpha.lanes = [
      { id: 'lane1', name: 'Lead bell', kind: 'instrument', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'bell' },
      { id: 'lane2', name: 'Drums', kind: 'audio', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'drums' },
    ];
    const beta = makeFixtureDoc('beta', 'Beta Sketch');
    beta.revision = 4;

    const fake = createAppFakeEngine({
      './api/projects/alpha/mix.wav?rev=29': 3200,
      './api/projects/alpha/renders/29/mix.wav': 3200,
      './api/projects/alpha/renders/23/mix.wav': 3200,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              { slug: 'alpha', title: 'Alpha Groove', revision: 29 },
              { slug: 'beta', title: 'Beta Sketch', revision: 4 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('projects/alpha/info')) {
        return new Response(
          JSON.stringify({
            project: 'alpha',
            revision: 29,
            lastSavedRevision: 29,
            renderStatus: 'current',
            latestRender: { revision: 29 },
            pins: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('projects/alpha/renders')) {
        return new Response(
          JSON.stringify({
            renders: [
              { schema: 'aus.render/1', project: 'alpha', revision: 29, path: 'alpha/29/mix.wav', durationSec: 32, sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1, stems: [], renderedAt: '', sha256: 'a' },
              { schema: 'aus.render/1', project: 'alpha', revision: 28, path: 'alpha/28/mix.wav', durationSec: 32, sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1, stems: [], renderedAt: '', sha256: 'question' },
              { schema: 'aus.render/1', project: 'alpha', revision: 23, path: 'alpha/23/mix.wav', durationSec: 32, sampleRate: 48000, bitDepth: 24, loudnessLufs: -15, peakDbfs: -2, stems: [], renderedAt: '', sha256: 'b' },
            ],
            questionRevisions: [28],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('projects/alpha')) {
        return new Response(JSON.stringify(alpha), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('projects/beta')) {
        return new Response(JSON.stringify(beta), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ renders: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    localStorage.setItem('aus.active-project', 'alpha');

    const { container } = render(
      <App panels={[...libraryUiModule.panels, ...arrangeUiModule.panels]} audioEngine={fake.engine} />,
    );

    await waitFor(() => expect(screen.getByTestId('save-status').textContent).toBe('Saved · rev 29'));

    const topbar = screen.getByTestId('studio-topbar');
    // No brand title, no flex-wrap, zero native <select> in the top bar
    expect(topbar.textContent).not.toContain('Audio Studio');
    expect(topbar.className).toContain('flex-nowrap');
    expect(topbar.className).toContain('aus-titlebar');
    expect(topbar.querySelectorAll('select')).toHaveLength(0);

    // Export is the ONLY filled primary button in the top bar (and on screen)
    const primaryButtons = container.querySelectorAll('.aus-btn-primary');
    expect(primaryButtons).toHaveLength(1);
    expect(primaryButtons[0].textContent).toContain('Export');

    // VS order check in DOM: switcher -> Transport -> A/B -> Save status -> Export
    const orderEls = [
      screen.getByTestId('project-switcher-trigger'),
      screen.getByRole('group', { name: 'Transport' }),
      screen.getByTestId('ab-segment'),
      screen.getByTestId('save-status'),
      screen.getByTestId('export-btn'),
    ];
    for (let i = 0; i < orderEls.length - 1; i += 1) {
      const pos = orderEls[i].compareDocumentPosition(orderEls[i + 1]);
      expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Questions' })).toBeNull();
    expect(screen.queryByTestId('approve-btn')).toBeNull();
    expect(screen.queryByTestId('keyboard-btn')).toBeNull();

    // Project switcher opens popover, searches, and switches project
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    const popover = screen.getByTestId('project-switcher-popover');
    expect(popover.textContent).toContain('Alpha Groove');
    expect(popover.textContent).toContain('Beta Sketch');
    fireEvent.change(screen.getByLabelText('Search projects'), { target: { value: 'Beta' } });
    expect(popover.textContent).not.toContain('Alpha Groove');
    expect(popover.textContent).toContain('Beta Sketch');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('project-switcher-popover')).toBeNull();

    expect(screen.queryByLabelText('Project library')).toBeNull();
    expect(screen.queryByTestId('right-panel')).toBeNull();
    expect(screen.queryByTestId('centre-split-divider')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show library · Alt+1' }));
    fireEvent.keyDown(window, { key: '3', altKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Show inspector · Alt+2' }));
    expect(screen.getByLabelText('Project library')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('aus.visible-panels:alpha')!)).toEqual({ left: true, right: true, bottom: true });

    // Right panel tabs are left-aligned at content width (not equal thirds)
    const rightTablist = screen.getByTestId('right-panel-tablist');
    expect(rightTablist.className).not.toContain('flex-1');
    expect(screen.getByTestId('right-tab-inspector').className).not.toContain('flex-1');
    expect(screen.getByTestId('right-tab-changes').className).not.toContain('flex-1');

    // Right panel is a VS-style tabbed panel: Inspector | Comments | Changes, each scrolling independently
    expect(screen.getByTestId('right-tab-inspector').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('right-panel-inspector')).toBeTruthy();
    expect(screen.queryByTestId('right-panel-comments')).toBeNull();
    expect(screen.queryByTestId('right-panel-changes')).toBeNull();

    expect(screen.queryByTestId('right-tab-comments')).toBeNull();
    expect(screen.queryByTestId('topbar-comment-btn')).toBeNull();

    // Clicking Changes switches to Changes tab
    fireEvent.click(screen.getByTestId('right-tab-changes'));
    expect(screen.getByTestId('right-tab-changes').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('right-panel-changes')).toBeTruthy();

    // 5px vertical divider exists between arranger and bottom editors
    const divider = screen.getByTestId('centre-split-divider');
    expect(divider.className).toContain('aus-separator-v');

    // A/B segment: "A · rev 23 | B · rev 29", click B plays B from same playhead with playing dot, popover picks rev
    expect(screen.getByTestId('ab-side-a').textContent).toContain('A · rev 23');
    expect(screen.getByTestId('ab-side-b').textContent).toContain('B · rev 29');
    fireEvent.click(screen.getByTestId('ab-side-b'));
    await waitFor(() => expect(screen.getByTestId('ab-playing-dot-B')).toBeTruthy());
    expect(useListeningStore.getState().ab).toEqual({ enabled: true, active: 'B', revA: 23, revB: 29 });

    // Export button opens ExportSheet without Cancel and with loudness readout using true minus signs
    fireEvent.click(screen.getByTestId('export-btn'));
    const exportSheet = screen.getByTestId('export-sheet');
    expect(exportSheet).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getByTestId('export-loudness').textContent).toContain('\u221214.0\u00a0LUFS \u00b7 \u22121.0\u00a0dBFS');
  });

  it('hides Approve on rev 0 (empty project)', async () => {
    const emptyDoc = makeFixtureDoc('empty', 'Empty Project');
    emptyDoc.revision = 0;
    emptyDoc.lanes = [];
    emptyDoc.samples = [];
    emptyDoc.instruments = [];
    emptyDoc.patterns = [];
    emptyDoc.clips = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'empty', title: 'Empty Project', revision: 0 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('projects/empty')) {
        return new Response(JSON.stringify(emptyDoc), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ renders: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    localStorage.setItem('aus.active-project', 'empty');

    render(<App panels={libraryUiModule.panels} />);
    await screen.findByTestId('project-switcher-trigger');
    expect(screen.queryByTestId('save-status')).toBeNull();
    expect(screen.getByTestId('export-btn').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('export-btn').getAttribute('aria-describedby')).toBe('export-disabled-reason');
    expect(screen.getByRole('tooltip', { hidden: true }).textContent).toBe('Nothing to export yet');
    fireEvent.click(screen.getByTestId('export-btn'));
    expect(screen.queryByRole('dialog', { name: 'Export audio' })).toBeNull();
    expect(screen.queryByText(/Not rendered yet/)).toBeNull();
    expect(screen.getByTestId('export-btn').className).not.toContain('aus-btn-primary');
    expect(screen.queryByTestId('approve-btn')).toBeNull();
    expect(screen.queryByTestId('approved-badge')).toBeNull();
  });

  it('computes arranger default height as lanes plus one empty lane with 160px minimum (item 15)', () => {
    expect(computeArrangerDefaultHeightPx({ lanes: [], sections: [] })).toBe(160);
    const twoLanesNoSec = computeArrangerDefaultHeightPx({
      lanes: [{ id: 'l1' }, { id: 'l2' }] as ProjectDoc['lanes'],
      sections: [],
    });
    const threeLanesNoSec = computeArrangerDefaultHeightPx({
      lanes: [{ id: 'l1' }, { id: 'l2' }, { id: 'l3' }] as ProjectDoc['lanes'],
      sections: [],
    });
    expect(twoLanesNoSec).toBeGreaterThanOrEqual(160);
    expect(threeLanesNoSec - twoLanesNoSec).toBe(52);
  });


});

describe('Show in folder (window.domios.revealPath) and Copy path fallbacks', () => {
  it('ExportSheet calls revealPath only from click, handles success, and falls back to Copy path and shows reveal refusal codes', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    const absWav = '/var/studio/exports/demo.wav';
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    // 1. Success path
    const revealSpy = vi.fn(async () => ({ ok: true }));
    window.domios = { revealPath: revealSpy };

    const { unmount } = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const revealBtn = await screen.findByTestId('export-reveal-btn');
    expect(revealBtn.textContent).toContain('Show in folder');
    expect(revealSpy).not.toHaveBeenCalled();

    fireEvent.click(revealBtn);
    await waitFor(() => expect(revealSpy).toHaveBeenCalledWith(absWav));
    expect(revealSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('export-reveal-btn').textContent).toContain('Show in folder');
    unmount();

    // 2. reveal_local_only fallback -> Copy path with the host error
    const remoteRevealSpy = vi.fn(async () => ({ ok: false, error: 'reveal_local_only' }));
    window.domios = { revealPath: remoteRevealSpy };
    const r2 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const btn2 = await screen.findByTestId('export-reveal-btn');
    expect(remoteRevealSpy).not.toHaveBeenCalled();
    fireEvent.click(btn2);

    await waitFor(() => {
      const updated = screen.getByTestId('export-reveal-btn');
      expect(updated.textContent).toContain('Copy path');
      expect(updated.getAttribute('data-mode')).toBe('copy');
    });
    expect(screen.getByTestId('export-status').textContent).toContain('reveal_local_only');

    fireEvent.click(screen.getByTestId('export-reveal-btn'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(absWav));
    r2.unmount();

    // 3. Generic { ok: false, error: 'path_not_allowed' } fallback -> Copy path with the host error
    const refusedRevealSpy = vi.fn(async () => ({ ok: false, error: 'path_not_allowed' }));
    window.domios = { revealPath: refusedRevealSpy };
    const r3 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    fireEvent.click(await screen.findByTestId('export-reveal-btn'));
    await waitFor(() => expect(screen.getByTestId('export-reveal-btn').textContent).toContain('Copy path'));
    expect(screen.getByTestId('export-status').textContent).toContain('path_not_allowed');
    r3.unmount();

    // 4. Missing API -> Copy path immediately
    delete (window as { domios?: unknown }).domios;
    const r4 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const btn4 = await screen.findByTestId('export-reveal-btn');
    expect(btn4.textContent).toContain('Copy path');
    fireEvent.click(btn4);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(absWav));
    r4.unmount();

    // 5. isRemoteMesh: true -> Copy path immediately without calling revealPath
    const meshSpy = vi.fn(async () => ({ ok: false, error: 'reveal_local_only' }));
    window.domios = { isRemoteMesh: true, revealPath: meshSpy };
    const r5 = render(
      <ExportSheet
        open
        doc={doc}
        onClose={() => {}}
        onExport={async () => ({ ok: true, message: 'Exported to exports/demo.wav', absolutePath: absWav })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export WAV' }));
    const btn5 = await screen.findByTestId('export-reveal-btn');
    expect(btn5.textContent).toContain('Copy path');
    expect(meshSpy).not.toHaveBeenCalled();
    r5.unmount();
  });

  it('App render line in Inspector shows Show in folder for latest mix.wav and falls back to Copy path', async () => {
    const doc = makeFixtureDoc('demo', 'Demo Track');
    doc.revision = 5;
    const renderRoot = '/var/studio/renders';
    const expectedMixPath = '/var/studio/renders/demo/5/mix.wav';

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const mockFetch = () =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
          return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 5 }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('projects/demo/info')) {
          return new Response(
            JSON.stringify({
              project: 'demo',
              revision: 5,
              lastSavedRevision: 5,
              renderStatus: 'current',
              latestRender: { revision: 5, path: 'demo/5/mix.wav' },
              link: { renderRoot },
              pins: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('projects/demo')) {
          return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ renders: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

    localStorage.setItem('aus.visible-panels:demo', JSON.stringify({ right: true }));
    // 1. Local desktop: revealPath called only from click, then falls back on { ok: false }
    const revealSpy = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'path_not_allowed' });
    window.domios = { revealPath: revealSpy };
    mockFetch();
    localStorage.setItem('aus.active-project', 'demo');

    const { unmount } = render(<App panels={libraryUiModule.panels} />);

    const renderBtn = await screen.findByTestId('render-reveal-btn');
    expect(screen.getByTestId('render-mix-line').textContent).toContain('mix.wav');
    expect(renderBtn.textContent).toContain('Show in folder');
    expect(revealSpy).not.toHaveBeenCalled();

    // First click succeeds
    fireEvent.click(renderBtn);
    await waitFor(() => expect(revealSpy).toHaveBeenCalledWith(expectedMixPath));
    expect(screen.getByTestId('render-reveal-btn').textContent).toContain('Show in folder');

    // Second click fails with { ok: false } -> switches to Copy path with no raw error
    fireEvent.click(screen.getByTestId('render-reveal-btn'));
    await waitFor(() => expect(screen.getByTestId('render-reveal-btn').textContent).toContain('Copy path'));
    expect(screen.getByTestId('render-mix-line').textContent).toContain('path_not_allowed');

    // Clicking Copy path copies absolute mix.wav path
    fireEvent.click(screen.getByTestId('render-reveal-btn'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedMixPath));
    unmount();

    // 2. Missing revealPath API -> Copy path immediately
    delete (window as { domios?: unknown }).domios;
    render(<App panels={libraryUiModule.panels} />);
    const copyBtn = await screen.findByTestId('render-reveal-btn');
    expect(copyBtn.textContent).toContain('Copy path');
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedMixPath));
  });
});
