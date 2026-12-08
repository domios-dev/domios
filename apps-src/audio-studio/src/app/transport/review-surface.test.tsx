// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectDoc, StudioEvent } from '../../shared/contract';
import arrangeUi from '../../domains/arrange/ui';
import { App } from '../App';
import { useSelection } from '../selection';
import { WebAudioEngine, type AudioBufferLike, type AudioBufferSourceNodeLike, type AudioContextLike } from './audio-engine';
import { useListeningStore } from './listening-store';

// Mock EventSource in happy-dom so we can push SSE ops_applied events deterministically
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  listeners = new Map<string, Set<(ev: MessageEvent) => void>>();
  onmessage: ((ev: MessageEvent) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (ev: MessageEvent) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(ev: StudioEvent) {
    const msg = { data: JSON.stringify(ev) } as MessageEvent;
    for (const fn of this.listeners.get(ev.type) ?? []) {
      fn(msg);
    }
  }
  close() {}
}

function makeDoc(revision = 5): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo Track',
    revision,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: { lane: 2, clip: 1, pat: 1, cmt: 0 },
    samples: [],
    instruments: [{ id: 'ins1', name: 'Bass', engine: 'subtractive', params: {}, version: 1 }],
    patterns: [{ id: 'pat1', name: 'Groove', instrumentId: 'ins1', lengthBeats: 4, notes: [] }],
    sections: [],
    lanes: [
      { id: 'lane1', name: 'Bass', kind: 'instrument', instrumentId: 'ins1', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'bass' },
      { id: 'lane2', name: 'Drums', kind: 'audio', gainDb: 0, pan: 0, mute: false, solo: false, stem: 'drums' },
    ],
    clips: [
      { id: 'clip1', laneId: 'lane1', startBeat: 0, lengthBeats: 16, source: { kind: 'pattern', patternId: 'pat1' }, offsetBeats: 0, loop: true, gainDb: 0 },
    ],

  };
}

function createFakeAudio(urlSizes: Record<string, number>) {
  let currentTime = 2.0;
  const starts: Array<{ when?: number; offset?: number }> = [];
  const gains: Array<{ value: number }> = [];
  const fetched: string[] = [];

  const ctx: AudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    state: 'running',
    destination: {},
    async resume() {},
    async decodeAudioData(buf: ArrayBuffer): Promise<AudioBufferLike> {
      const duration = Math.max(1, buf.byteLength / 100);
      return { duration, sampleRate: 48000, numberOfChannels: 2, length: Math.round(duration * 48000) };
    },
    createBufferSource(): AudioBufferSourceNodeLike {
      return {
        buffer: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        onended: null,
        connect() {},
        start(when, offset) {
          starts.push({ when, offset });
        },
        stop() {},
      };
    },
    createGain() {
      const g = { value: 1 };
      gains.push(g);
      return {
        gain: {
          get value() {
            return g.value;
          },
          set value(v: number) {
            g.value = v;
          },
          setValueAtTime(v: number) {
            g.value = v;
          },
        },
        connect() {},
      };
    },
  };

  const engine = new WebAudioEngine({
    createAudioContext: () => ctx,
    fetcher: async (url) => {
      fetched.push(url);
      const sz = urlSizes[url];
      if (sz === undefined) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      return { ok: true, status: 200, async arrayBuffer() { return new ArrayBuffer(sz); } };
    },
    scheduleAheadSec: 0.005,
  });

  return { engine, starts, gains, fetched, setTime: (t: number) => { currentTime = t; } };
}

beforeEach(() => {
  localStorage.removeItem('aus.visible-panels');
  localStorage.setItem('aus.active-project', 'demo');
  FakeEventSource.instances = [];
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  useSelection.getState().set(null);
  useListeningStore.getState().sync({
    revision: 0,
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

describe('Monitor S/M client-side stem sum and Changes before/after', () => {
  it('monitor solo plays client-side stems with per-lane gains, creates zero ops, and leaves revision unchanged', async () => {
    const doc = makeDoc(5);
    const fake = createFakeAudio({
      './api/projects/demo/mix.wav?rev=5': 1600,
      './api/projects/demo/renders/5/mix.wav': 1600,
      './api/projects/demo/renders/5/stems/bass.wav': 1600,
      './api/projects/demo/renders/5/stems/drums.wav': 1600,
    });

    const opsCalls: unknown[] = [];
    let stemRequests = 0;
    let stemReady = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/ops')) {
        opsCalls.push(init?.body);
      }
      if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 5 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const manifest = {
        schema: 'aus.render/1', project: 'demo', revision: 5, path: 'demo/5/mix.wav', durationSec: 16,
        sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1,
        stems: [{ name:'bass', lane:'lane1', path:'demo/5/stems/bass.wav' }, { name:'drums', lane:'lane2', path:'demo/5/stems/drums.wav' }],
        renderedAt:'', sha256:'a',
      };
      if (url.endsWith('projects/demo/renders/5/stems') && init?.method === 'POST') {
        stemRequests++; stemReady = true;
        return new Response(JSON.stringify({render:manifest}), {status:200, headers:{'content-type':'application/json'}});
      }
      if (url.endsWith('projects/demo/renders')) {
        return new Response(JSON.stringify({renders:[{...manifest, stems:stemReady ? manifest.stems : []}]}), {status:200, headers:{'content-type':'application/json'}});
      }
      if (url.endsWith('projects/demo')) {
        return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    render(<App panels={arrangeUi.panels} audioEngine={fake.engine} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Solo Bass' })).toBeTruthy());

    // Click S on Bass -> preloads stems and sets monitor solo, NEVER calls /ops!
    fireEvent.click(screen.getByRole('button', { name: 'Solo Bass' }));
    expect(useListeningStore.getState().monitor.solo).toEqual(['lane1']);
    await waitFor(() => expect(stemRequests).toBe(1));

    // Press Play -> starts both stems synchronized, lane1 gain=1, lane2 gain=0
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(fake.gains.length).toBe(2));
    expect(fake.gains[0].value).toBe(1);
    expect(fake.gains[1].value).toBe(0);
    expect(fake.starts[0].when).toBe(fake.starts[1].when);

    // Zero ops created, revision still 5
    expect(opsCalls).toHaveLength(0);
    expect(useListeningStore.getState().revision).toBe(5);
  });

  it('Changes entry: hover outlines changed ids and Listen before/after switches A/B', async () => {
    let currentDoc = makeDoc(5);
    const fake = createFakeAudio({
      './api/projects/demo/mix.wav?rev=5': 1600,
      './api/projects/demo/mix.wav?rev=6': 1600,
      './api/projects/demo/renders/5/mix.wav': 1600,
      './api/projects/demo/renders/6/mix.wav': 1600,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: currentDoc.revision }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('projects/demo/renders')) {
        return new Response(
          JSON.stringify({
            renders: [
              { schema: 'aus.render/1', project: 'demo', revision: 6, path: 'demo/6/mix.wav', durationSec: 16, sampleRate: 48000, bitDepth: 24, loudnessLufs: -14, peakDbfs: -1, stems: [], renderedAt: '', sha256: 'b' },
              { schema: 'aus.render/1', project: 'demo', revision: 5, path: 'demo/5/mix.wav', durationSec: 16, sampleRate: 48000, bitDepth: 24, loudnessLufs: -15, peakDbfs: -2, stems: [], renderedAt: '', sha256: 'a' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('projects/demo')) {
        return new Response(JSON.stringify(currentDoc), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { container } = render(<App panels={arrangeUi.panels} audioEngine={fake.engine} />);
    await waitFor(() => expect(container.querySelector('[data-agent-id="clip:clip1"]')).not.toBeNull());

    // Simulate agent edit via SSE ops_applied (rev 6 modifying clip1) with agent-supplied summary sentence
    currentDoc = makeDoc(6);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    expect(es).toBeDefined();
    es.emit({
      type: 'ops_applied',
      project: 'demo',
      revision: 6,
      entryId: 'e6_abc',
      actor: { kind: 'agent', label: 'Composer' },
      diff: { added: [], updated: ['clip1'], removed: [] },
      summary: 'Dropped Drums by 3 dB in the chorus',
    });

    // Also emit a second SSE ops_applied without summary -> derives deterministic sentence from doc + diff, never raw ids
    es.emit({
      type: 'ops_applied',
      project: 'demo',
      revision: 7,
      entryId: 'e7_def',
      actor: { kind: 'agent' },
      diff: { added: [], updated: ['clip1'], removed: [] },
    });

    // Open the collapsed inspector before selecting Changes.
    const showInspector = screen.queryByRole('button', { name: 'Show inspector · Alt+2' });
    if (showInspector) fireEvent.click(showInspector);
    fireEvent.click(screen.getByRole('tab', { name: 'Changes' }));

    const entryLi = await waitFor(() => {
      const el = container.querySelector('[data-entry-id="e6_abc"]');
      expect(el).not.toBeNull();
      return el!;
    });

    // Entry shows the summary, actor, revision, and Listen segment
    expect(entryLi.querySelector('[data-testid="change-summary"]')?.textContent).toBe('Dropped Drums by 3 dB in the chorus');
    expect(entryLi.querySelector('[data-testid="change-actor-dot"]')?.className).toContain('aus-dot-idle');
    expect(entryLi.querySelector('[data-testid="change-meta"]')?.textContent).toContain('Composer');
    expect(entryLi.querySelector('[data-testid="change-meta"]')?.textContent).toContain('rev 6');
    expect(entryLi.textContent).not.toContain('e6_abc');

    const listenSegment = entryLi.querySelector('[data-testid="change-listen-segment"]');
    expect(listenSegment).not.toBeNull();
    expect(listenSegment!.className).toContain('aus-segmented');
    expect(listenSegment!.querySelectorAll('button')).toHaveLength(2);

    expect(screen.queryByRole('button', { name: 'Ask to revert e6_abc' })).toBeNull();

    // Second entry without summary derives name-based sentence and capitalised actor name
    const derivedLi = container.querySelector('[data-entry-id="e7_def"]')!;
    expect(derivedLi.querySelector('[data-testid="change-summary"]')?.textContent).toBe('Updated Groove');
    expect(derivedLi.querySelector('[data-testid="change-meta"]')?.textContent).toContain('Composer');
    expect(derivedLi.textContent).not.toContain('clip1');
    expect(derivedLi.textContent).not.toContain('e7_def');

    // Hover outlines the changed id (clip1)
    fireEvent.mouseEnter(entryLi);
    expect(container.querySelector('[data-agent-id="clip:clip1"]')?.getAttribute('data-aus-changed')).toBe('true');

    // Listen before -> sets A=rev 5, B=rev 6, active=A
    fireEvent.click(screen.getByRole('button', { name: 'Listen before e6_abc' }));
    expect(useListeningStore.getState().ab).toEqual({ enabled: true, active: 'A', revA: 5, revB: 6 });

    // Listen after -> active=B (rev 6)
    fireEvent.click(screen.getByRole('button', { name: 'Listen after e6_abc' }));
    expect(useListeningStore.getState().ab).toEqual({ enabled: true, active: 'B', revA: 5, revB: 6 });

    // Switch back to Inspector, then dispatch aus:open-change -> switches to Changes, scrolls to & highlights entry
    fireEvent.click(screen.getByRole('tab', { name: 'Inspector' }));
    expect(screen.getByTestId('right-tab-inspector').getAttribute('aria-selected')).toBe('true');

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.dispatchEvent(new CustomEvent('aus:open-change', { detail: { entryId: 'e6_abc' } }));

    await waitFor(() => {
      expect(screen.getByTestId('right-tab-changes').getAttribute('aria-selected')).toBe('true');
      const highlighted = container.querySelector('[data-entry-id="e6_abc"]');
      expect(highlighted).not.toBeNull();
      expect(highlighted?.getAttribute('data-aus-target')).toBe('true');
      expect(highlighted?.getAttribute('data-aus-change-highlight')).toBe('true');
    });
    expect(scrollSpy).toHaveBeenCalled();
  });

  it('Changes hides Before/After on questions and keeps owner Undo and agent listening controls', async () => {
    const currentDoc = makeDoc(10);
    const fake = createFakeAudio({
      './api/projects/demo/mix.wav?rev=10': 1600,
    });

    const undoCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/undo') && init?.method === 'POST') {
        undoCalls.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({
            revision: 11,
            entryId: 'e11_undo',
            applied: 1,
            dryRun: false,
            diff: { added: [], updated: [], removed: ['smp2'] },
            summary: 'Reverted rev 8',
            newIds: {},
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/log')) {
        return new Response(
          JSON.stringify({
            entries: [
              {
                entryId: 'e10_reply',
                revision: 10,
                actor: { kind: 'agent', label: 'Composer' },
                summary: 'Replied to a question',
                at: '2026-12-02T18:42:49.000Z',
                changedIds: ['ask1'],
              },
              {
                entryId: 'e9_comment',
                revision: 9,
                actor: { kind: 'owner' },
                summary: 'Asked a question',
                at: '2026-12-02T18:42:48.000Z',
                changedIds: ['ask1'],
              },
              {
                entryId: 'e8_sample',
                revision: 8,
                actor: { kind: 'owner' },
                summary: 'Added sample bell.wav',
                at: '2026-12-02T18:42:47.000Z',
                changedIds: ['smp2'],
              },
              {
                entryId: 'e7_mix',
                revision: 7,
                actor: { kind: 'agent', label: 'Composer' },
                summary: 'Raised Lead Bell by 2 dB',
                at: '2026-12-02T18:42:46.000Z',
                changedIds: ['lane1'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('./api/projects') || url.endsWith('/api/projects')) {
        return new Response(JSON.stringify({ projects: [{ slug: 'demo', title: 'Demo Track', revision: 10 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('projects/demo')) {
        return new Response(JSON.stringify(currentDoc), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ renders: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const { container } = render(<App panels={arrangeUi.panels} audioEngine={fake.engine} />);
    await waitFor(() => expect(container.querySelector('[data-agent-id="clip:clip1"]')).not.toBeNull());

    const showInspector = screen.queryByRole('button', { name: 'Show inspector · Alt+2' });
    if (showInspector) fireEvent.click(showInspector);
    fireEvent.click(screen.getByRole('tab', { name: 'Changes' }));

    await waitFor(() => {
      expect(container.querySelector('[data-entry-id="e10_reply"]')).not.toBeNull();
    });

    // 1. Agent question reply: no Before/After, no Ask to revert, no Undo
    const agentCommentLi = container.querySelector('[data-entry-id="e10_reply"]')!;
    expect(agentCommentLi.querySelector('[data-testid="change-listen-segment"]')).toBeNull();
    expect(agentCommentLi.querySelector('[data-testid="change-undo-link"]')).toBeNull();
    expect(agentCommentLi.textContent).not.toContain('Before');
    expect(agentCommentLi.textContent).not.toContain('After');
    expect(agentCommentLi.textContent).not.toContain('Ask to revert');
    expect(agentCommentLi.textContent).not.toContain('Undo');

    // 2. Owner question entry: no Before/After, no Ask to revert, no Undo
    const ownerCommentLi = container.querySelector('[data-entry-id="e9_comment"]')!;
    expect(ownerCommentLi.querySelector('[data-testid="change-listen-segment"]')).toBeNull();
    expect(ownerCommentLi.querySelector('[data-testid="change-undo-link"]')).toBeNull();
    expect(ownerCommentLi.textContent).not.toContain('Before');
    expect(ownerCommentLi.textContent).not.toContain('After');
    expect(ownerCommentLi.textContent).not.toContain('Ask to revert');
    expect(ownerCommentLi.textContent).not.toContain('Undo');

    // 3. Non-question owner entry: quiet Undo link instead of Ask to revert, calling POST /ops/:entryId/undo
    const ownerSampleLi = container.querySelector('[data-entry-id="e8_sample"]')!;
    expect(ownerSampleLi.textContent).not.toContain('Ask to revert');
    const undoBtn = ownerSampleLi.querySelector('[data-testid="change-undo-link"]') as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    expect(undoBtn.className).toContain('aus-text-link');
    expect(undoBtn.textContent).toBe('Undo');

    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoCalls).toHaveLength(1));
    expect(undoCalls[0].url).toBe('./api/projects/demo/ops/e8_sample/undo');
    expect(undoCalls[0].body).toEqual({ expectedRevision: 10, actor: { kind: 'owner' } });

    // 4. Agent edit: Before | After, no Undo
    const agentMixLi = container.querySelector('[data-entry-id="e7_mix"]')!;
    expect(agentMixLi.querySelector('[data-testid="change-listen-segment"]')).not.toBeNull();
    expect(agentMixLi.querySelector('[data-testid="change-undo-link"]')).toBeNull();
    expect(agentMixLi.textContent).toContain('Before');
    expect(agentMixLi.textContent).toContain('After');
    expect(agentMixLi.textContent).not.toContain('Ask to revert');

    // 5. Live SSE question entry without changedIds still hides Before/After & revert; live SSE owner sample gets Undo
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es.emit({
      type: 'ops_applied',
      project: 'demo',
      revision: 11,
      entryId: 'e11_sse_cmt',
      actor: { kind: 'owner' },
      diff: { added: [], updated: [], removed: [] },
      summary: 'Asked a question',
    });
    es.emit({
      type: 'ops_applied',
      project: 'demo',
      revision: 12,
      entryId: 'e12_sse_owner',
      actor: { kind: 'owner' },
      diff: { added: ['smp3'], updated: [], removed: [] },
      summary: 'Added sample snare.wav',
    });

    await waitFor(() => {
      expect(container.querySelector('[data-entry-id="e12_sse_owner"]')).not.toBeNull();
    });
    const sseCmtLi = container.querySelector('[data-entry-id="e11_sse_cmt"]')!;
    expect(sseCmtLi.querySelector('[data-testid="change-listen-segment"]')).toBeNull();
    expect(sseCmtLi.querySelector('[data-testid="change-undo-link"]')).toBeNull();
    expect(sseCmtLi.textContent).not.toContain('Ask to revert');

    const sseOwnerLi = container.querySelector('[data-entry-id="e12_sse_owner"]')!;
    expect(sseOwnerLi.querySelector('[data-testid="change-undo-link"]')).not.toBeNull();
    expect(sseOwnerLi.textContent).not.toContain('Ask to revert');
  });
});
it('renders legacy note changes with the current note name and a human actor', async () => {
  localStorage.removeItem('aus.visible-panels:demo');
  const doc = makeDoc(5);
  doc.patterns[0].notes = [{ id: 'n1', pitch: 64, startBeat: 8, durBeats: 1, velocity: 0.8 }];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/projects')) return Response.json({ projects: [{ slug: doc.slug, title: doc.title, revision: doc.revision }] });
    if (url.endsWith('/projects/demo')) return Response.json(doc);
    if (url.includes('/log?')) return Response.json({ entries: [
      { entryId: 'legacy1', revision: 5, actor: { kind: 'agent', label: 'arrange-apply' }, summary: 'note.set (~1)', changedIds: ['n1'], at: '2026-12-02T10:00:00Z' },
      { entryId: 'legacy2', revision: 4, actor: { kind: 'agent' }, summary: 'note.set (~1)', changedIds: ['n1'], at: '2026-12-02T09:00:00Z' },
    ] });
    return Response.json({ renders: [], asks: [] });
  });
  const { container } = render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show inspector · Alt+2' }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Changes' }));
  await waitFor(() => expect(container.querySelector('[data-entry-id="legacy1"]')).not.toBeNull());
  for (const id of ['legacy1', 'legacy2']) {
    const row = container.querySelector(`[data-entry-id="${id}"]`)!;
    expect(row.textContent).toContain('Composer');
    expect(row.textContent).toContain('Edited E4 in Groove (now at bar 3)');
    expect(row.textContent).not.toContain('note.set');
    expect(row.textContent).not.toContain('arrange-apply');
  }
});
