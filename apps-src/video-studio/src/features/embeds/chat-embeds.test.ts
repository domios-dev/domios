import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createEmbedActionGuard,
  createThrottledEmbedStatePublisher,
  detectEmbedRoute,
  openEmbedInApp,
  sanitizeEmbedStateSnapshot,
} from './embed-bridge';
import {
  selectReferencesForEmbed,
  selectRenderProgressForEmbed,
  selectShotsForEmbed,
  selectTakesForEmbed,
  selectTimelineRangeForEmbed,
} from './embed-selectors';
import { apiUrl } from '../../shared/api-contract';
import type { ExportJob, ProjectState } from '../../shared/schema';

const FIXTURE_PROJECT = {
  schemaVersion: 1,
  metadata: {
    slug: 'teaser',
    title: 'Teaser Cut',
    description: '',
    fps: 30,
    durationSec: 18,
    revision: 7,
    theme: 'dark',
    createdAt: '2026-12-03T00:00:00Z',
    updatedAt: '2026-12-03T00:00:00Z',
    canvas: { width: 1920, height: 1080, aspectRatio: '16:9' },
  },
  mediaBin: [
    {
      id: 'med_take1',
      name: 's01-take-1.mp4',
      kind: 'video',
      relPath: 'media/s01-take-1.mp4',
      thumbRelPath: 'media/thumbs/s01-take-1.jpg',
      durationSec: 3,
      width: 1920,
      height: 1080,
      mimeType: 'video/mp4',
      addedAt: '2026-12-03T00:00:00Z',
    },
    {
      id: 'med_take2',
      name: 's01-take-2.mp4',
      kind: 'video',
      relPath: 'media/s01-take-2.mp4',
      thumbRelPath: 'media/thumbs/s01-take-2.jpg',
      durationSec: 3,
      width: 1920,
      height: 1080,
      mimeType: 'video/mp4',
      addedAt: '2026-12-03T00:00:00Z',
    },
    {
      id: 'med_kf1',
      name: 's01-kf-000.png',
      kind: 'reference',
      relPath: 'media/s01-kf-000.png',
      width: 1920,
      height: 1080,
      mimeType: 'image/png',
      addedAt: '2026-12-03T00:00:00Z',
    },
  ],
  captions: {
    activeTrackId: 'cap_1',
    tracks: [
      {
        id: 'cap_1',
        label: 'Main Captions',
        language: 'en',
        cues: [
          { id: 'cue_1', startSec: 0, endSec: 2.8, text: 'Every frame starts locked to the beat.' },
        ],
      },
    ],
  },
  timeline: {
    zoomPxPerSec: 80,
    tracks: [
      { id: 'trk_v1', name: 'V1 · Cut', kind: 'video', order: 0, visible: true, muted: false, locked: false },
      { id: 'trk_a1', name: 'A1 · Music', kind: 'audio', order: 1, visible: true, muted: false, locked: false },
    ],
    clips: [
      {
        id: 'clip_s01',
        trackId: 'trk_v1',
        name: 'S01 · Opening',
        startSec: 0,
        durationSec: 3,
        inSec: 0,
        playbackRate: 1,
        volume: 1,
        muted: false,
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5 },
        keyframes: [],
        slot: {
          shotId: 'S01',
          act: 'Act 1',
          status: 'selected',
          srcInFrame: 0,
          srcOutFrame: 90,
          gridFrames: 73,
          prompt: 'Wide night street establishing shot',
          beatBar: 1,
          beatSec: 0,
          keys: [{ id: 'kf-f000', frameIndex: 0, sourceGuideFrame: 0, path: 'media/s01-kf-000.png', label: 'Opening key' }],
          refs: [
            { role: 'original_reference', path: 'media/orig.png', label: 'Hero ref', pinned: true },
            { role: 'camera', path: 'media/cam.json', label: 'Dolly push' },
          ],
          guidePasses: [{ kind: 'depth', path: 'media/depth.png', label: 'Depth pass' }],
          takes: [
            { id: 't1', label: 'Take 1', path: 'media/s01-take-1.mp4', engineId: 'video-diffusion', recipeId: 'i2v-cinematic', seed: 101, gateVerdicts: { take: 'pass' } },
            { id: 't2', label: 'Take 2', path: 'media/s01-take-2.mp4', engineId: 'video-diffusion', recipeId: 'i2v-cinematic', seed: 202, gateVerdicts: { take: 'pass' } },
          ],
          selectedTakeId: 't2',
          gateVerdicts: { guide: 'pass', keys: 'pass', take: 'pass' },
        },
      },
      {
        id: 'clip_s05',
        trackId: 'trk_v1',
        name: 'S05 · Vapor Pull-Back',
        startSec: 3,
        durationSec: 4,
        inSec: 0,
        playbackRate: 1,
        volume: 1,
        muted: false,
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5 },
        keyframes: [],
        slot: {
          shotId: 'S05',
          status: 'rendering',
          srcInFrame: 0,
          srcOutFrame: 120,
          gridFrames: 97,
          prompt: 'Slow pull-back through mist',
          keys: [{ id: 'kf-f000', frameIndex: 0, sourceGuideFrame: 0, path: 'media/s01-kf-000.png' }],
          refs: [],
          guidePasses: [],
          takes: [],
        },
        generation: {
          id: 'gen_s05',
          status: 'running',
          progress: 0.48,
          eta: 210,
          engineId: 'video-diffusion',
          recipe: 'i2v-cinematic',
          nodeName: 'Render Node A',
          jobId: 'rnd_16',
        },
      },
      {
        id: 'clip_music',
        trackId: 'trk_a1',
        name: 'Score',
        startSec: 0,
        durationSec: 18,
        inSec: 0,
        playbackRate: 1,
        volume: 1,
        muted: false,
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5 },
        keyframes: [],
        appLink: {
          app: 'audio-studio',
          project: 'night-skyline-score',
          target: 'mix',
          revision: 141,
          follow: 'latest',
          title: 'Night Skyline Score',
        },
      },
    ],
  },
  comments: [],
  changeLog: [],
} as unknown as ProjectState;

describe('Chat App Embeds Contract (domios-app.json)', () => {
  it('declares all 5 required embed views complying with every field and schema bound', async () => {
    const manifestPath = path.join(process.cwd(), 'domios-app.json');
    const raw = await fsp.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(raw);

    expect(manifest.slug).toBe('video-studio');
    expect(Array.isArray(manifest.embeds)).toBe(true);
    expect(manifest.embeds.length).toBe(5);
    expect(manifest.embeds.length).toBeLessThanOrEqual(16);

    const ids = manifest.embeds.map((e: { id: string }) => e.id);
    expect(ids).toEqual(['shots', 'timeline-range', 'take-compare', 'render-progress', 'references']);

    for (const view of manifest.embeds) {
      expect(view.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
      expect(view.title.length).toBeGreaterThanOrEqual(1);
      expect(view.title.length).toBeLessThanOrEqual(120);
      expect(view.route).toMatch(/^\/[a-z0-9/_-]+$/i);
      expect(view.route).not.toContain('..');
      expect(view.height.min).toBeGreaterThanOrEqual(80);
      expect(view.height.max).toBeLessThanOrEqual(640);
      expect(view.height.default).toBeGreaterThanOrEqual(view.height.min);
      expect(view.height.default).toBeLessThanOrEqual(view.height.max);
      expect(Buffer.byteLength(JSON.stringify(view.params), 'utf8')).toBeLessThanOrEqual(16 * 1024);
      expect(view.params.type).toBe('object');
      expect(view.open_object).toBeTruthy();
    }

    const liveView = manifest.embeds.find((e: { id: string }) => e.id === 'render-progress');
    expect(liveView.live).toBe(true);
    expect(liveView.throttle_ms).toBeGreaterThanOrEqual(500);
    expect(liveView.throttle_ms).toBeLessThanOrEqual(5000);
  });
});

describe('Embed Bridge, Routing, Read-Only & Live State Throttling', () => {
  it('detects standalone, local /apps/<id>/embed/, and mesh /mesh-apps/<peer>/<id>/embed/ routes', () => {
    const r1 = detectEmbedRoute({
      pathname: '/embed/shots',
      search: '?params=%7B%22project%22%3A%22teaser%22%2C%22ids%22%3A%5B%22S01%22%5D%7D',
    });
    expect(r1?.view).toBe('shots');
    expect(r1?.params).toEqual({ project: 'teaser', ids: ['S01'] });
    expect(r1?.readOnly).toBe(false);

    const r2 = detectEmbedRoute(
      { pathname: '/mesh-apps/peer-1/app_12345678/embed/take-compare', search: '?readOnly=1' },
      { isEmbed: true, embed: { mode: 'embed', view: 'take-compare', readOnly: true, params: { shotId: 'S01', takes: ['t1', 't2'] } } },
    );
    expect(r2?.view).toBe('take-compare');
    expect(r2?.readOnly).toBe(true);
    expect(r2?.params).toEqual({ shotId: 'S01', takes: ['t1', 't2'] });

    const r3 = detectEmbedRoute({ pathname: '/', search: '?embed=render-progress&params=%7B%22jobId%22%3A%22rnd_16%22%7D' });
    expect(r3?.view).toBe('render-progress');
    expect(r3?.live).toBe(true);
    expect(r3?.throttleMs).toBe(500);
  });

  it('builds mesh-safe and standalone sub-route API URLs cleanly', () => {
    const prevWindow = globalThis.window;
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { pathname: '/embed/shots' } },
      });
      expect(apiUrl('projects/teaser')).toBe('/api/projects/teaser');

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { pathname: '/apps/app_00112233/embed/shots' } },
      });
      expect(apiUrl('projects/teaser')).toBe('/apps/app_00112233/api/projects/teaser');

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { pathname: '/mesh-apps/peerA/app_00112233/embed/shots' } },
      });
      expect(apiUrl('projects/teaser')).toBe('/mesh-apps/peerA/app_00112233/api/projects/teaser');

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          location: { pathname: '/embed/shots' },
          domios: { apiUrl: (rel: string) => `/custom-base/api/${rel}` },
        },
      });
      expect(apiUrl('projects/teaser')).toBe('/custom-base/api/projects/teaser');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    }
  });

  it('enforces readOnly and one-in-flight guard on embed actions and openApp', async () => {
    const actionSpy = vi.fn();
    const openAppSpy = vi.fn();
    const roGuard = createEmbedActionGuard(true, { action: actionSpy });
    expect(await roGuard.send('approve', { label: 'Approve S01' })).toEqual({ ok: false, reason: 'read_only' });
    expect(actionSpy).not.toHaveBeenCalled();

    expect(
      await openEmbedInApp({ readOnly: true, object: 'S01', project: 'teaser', view: 'shots' }, { openApp: openAppSpy }),
    ).toEqual({ ok: false, reason: 'read_only' });
    expect(openAppSpy).not.toHaveBeenCalled();

    let resolvePending!: () => void;
    const pendingAction = vi.fn(() => new Promise<void>((res) => { resolvePending = res; }));
    const liveGuard = createEmbedActionGuard(false, { action: pendingAction });
    const first = liveGuard.send('approve', { label: 'Approve S01', shotId: 'S01' });
    const second = await liveGuard.send('redo', { label: 'Redo S01', shotId: 'S01' });
    expect(second).toEqual({ ok: false, reason: 'in_flight' });
    resolvePending();
    expect(await first).toEqual({ ok: true });
    expect(pendingAction).toHaveBeenCalledTimes(1);

    expect(
      await openEmbedInApp({ readOnly: false, object: 'S01', project: 'teaser', view: 'shots' }, { openApp: openAppSpy }),
    ).toEqual({ ok: true });
    expect(openAppSpy).toHaveBeenCalledWith('video-studio', {
      object: 'S01',
      payload: { project: 'teaser', view: 'shots' },
    });
  });

  it('sanitizes and throttles embedState snapshots per contract limits', () => {
    const hugeDataUri = `data:image/png;base64,${'A'.repeat(70_000)}`;
    const clean = sanitizeEmbedStateSnapshot({
      status: 'S'.repeat(200),
      progress: 142.3,
      summary: 'M'.repeat(300),
      thumbnailUrl: hugeDataUri,
    });
    expect(clean.status?.length).toBe(160);
    expect(clean.progress).toBe(100);
    expect(clean.summary?.length).toBe(240);
    expect(clean.thumbnailUrl).toBeUndefined();

    const embedStateSpy = vi.fn();
    const pub = createThrottledEmbedStatePublisher(500, { embedState: embedStateSpy });
    expect(pub.publish({ status: 'Stage 1 · 10%', progress: 10 })).toBe(true);
    expect(pub.publish({ status: 'Stage 1 · 20%', progress: 20 })).toBe(false);
    expect(embedStateSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Embed View Selectors (All 5 Views)', () => {
  it('selects shots strip with poster-first media, captions, status, and missing fallback', () => {
    const cards = selectShotsForEmbed(FIXTURE_PROJECT, ['S01', 'S05', 'S99']);
    expect(cards.map((c) => c.shotId)).toEqual(['S01', 'S05', 'S99']);
    expect(cards[0].statusLabel).toBe('Done');
    expect(cards[0].caption).toBe('Every frame starts locked to the beat.');
    expect(cards[0].posterUrl).toContain('med_take2/thumb');
    expect(cards[0].videoUrl).toContain('med_take2/stream');
    expect(cards[1].statusLabel).toBe('Generating 48%');
    expect(cards[2].missing).toBe(true);
  });

  it('selects timeline-range slice with proportional positions, socket flags, and linked audio', () => {
    const tl = selectTimelineRangeForEmbed(FIXTURE_PROJECT, 0, 6);
    expect(tl.spanSec).toBe(6);
    expect(tl.lanes.length).toBe(2);
    expect(tl.lanes[0].clips.map((c) => c.clipId)).toEqual(['clip_s01', 'clip_s05']);
    expect(tl.lanes[0].clips[0].leftPct).toBe(0);
    expect(tl.lanes[0].clips[0].widthPct).toBe(50);
    expect(tl.lanes[0].clips[1].isUnrenderedSocket).toBe(true);
    expect(tl.lanes[1].clips[0].isAppLink).toBe(true);
    expect(tl.lanes[1].clips[0].name).toContain('rev 141');
  });

  it('selects take-compare candidates with humanized engine/recipe, verdict, and active take', () => {
    const cmp = selectTakesForEmbed(FIXTURE_PROJECT, 'S01', ['t1', 't2']);
    expect(cmp.shotId).toBe('S01');
    expect(cmp.takes.length).toBe(2);
    expect(cmp.takes[0].engineRecipe).toBe('Video Diffusion · Cinematic');
    expect(cmp.takes[0].verdictLabel).toBe('Pass');
    expect(cmp.takes[0].isActive).toBe(false);
    expect(cmp.takes[1].isActive).toBe(true);
  });

  it('selects live render-progress for both export jobs and clip generations', () => {
    const gen = selectRenderProgressForEmbed(FIXTURE_PROJECT, [], 'rnd_16', 'S05');
    expect(gen.found).toBe(true);
    expect(gen.kind).toBe('generation');
    expect(gen.progressPct).toBe(48);
    expect(gen.stageLabel).toBe('Generating');
    expect(gen.etaLabel).toBe('~4 min');
    expect(gen.statusLineForHost).toContain('48%');

    const mockExportJob: ExportJob = {
      jobId: 'exp_99',
      projectSlug: 'teaser',
      preset: 'hero_16x9_share',
      status: 'encoding',
      phase: 'Encoding',
      progressPct: 64,
      frame: 192,
      totalFrames: 300,
      etaSeconds: 18,
      outputs: [],
      logs: [],
      createdAt: '2026-12-03T00:00:00Z',
      updatedAt: '2026-12-03T00:00:00Z',
    };
    const exp = selectRenderProgressForEmbed(FIXTURE_PROJECT, [mockExportJob], 'exp_99');
    expect(exp.found).toBe(true);
    expect(exp.kind).toBe('export');
    expect(exp.progressPct).toBe(64);
    expect(exp.etaLabel).toBe('~18s');
    expect(exp.summary).toContain('192/300 frames');
    // Active export without poster yet falls back to project's first visual clip poster (not blank)
    expect(exp.thumbnailUrl).toBeTruthy();

    const completedJobWithPoster = {
      ...mockExportJob,
      jobId: 'exp_100',
      status: 'completed' as const,
      phase: 'completed',
      progressPct: 100,
      posterUrl: './api/projects/teaser/renders/teaser-hero.mp4/thumb',
      outputs: [
        {
          kind: 'video' as const,
          filename: 'teaser-hero.mp4',
          relPath: 'renders/teaser-hero.mp4',
          url: './api/projects/teaser/renders/teaser-hero.mp4',
          sizeBytes: 12345,
          mimeType: 'video/mp4',
        },
      ],
    };
    const doneExp = selectRenderProgressForEmbed(FIXTURE_PROJECT, [completedJobWithPoster], 'exp_100');
    expect(doneExp.stageLabel).toBe('Done');
    expect(doneExp.thumbnailUrl).toContain('/api/projects/teaser/renders/teaser-hero.mp4/thumb');
  });

  it('selects references ordered (keys, refs, guide passes) with optional filter', () => {
    const allRefs = selectReferencesForEmbed(FIXTURE_PROJECT, 'S01');
    expect(allRefs.items.length).toBe(4);
    expect(allRefs.items[0].roleLabel).toBe('Key 1 · f000');
    expect(allRefs.items[1].pinned).toBe(true);
    expect(allRefs.items[2].isCamera).toBe(true);
    expect(allRefs.items[3].isGrey).toBe(true);

    const filtered = selectReferencesForEmbed(FIXTURE_PROJECT, 'S01', ['kf-f000']);
    expect(filtered.items.length).toBe(1);
    expect(filtered.items[0].id).toBe('kf-f000');
  });
});
