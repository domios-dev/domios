import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerApp } from './app';
import { createRenderDomain } from '../src/domains/render/server';
import { createSynthDomain } from '../src/domains/synth/server';
import type { StudioEvent } from '../src/shared/contract';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'aus-projects-folder-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const jsonInit = (body: unknown) => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function listProjects(app: Awaited<ReturnType<typeof createServerApp>>['app']) {
  const res = await app.request('http://localhost/api/projects');
  expect(res.status).toBe(200);
  return ((await res.json()) as { projects: Array<{ slug: string; title: string; dir: string }> }).projects;
}

describe('projects folder live config (/api/config)', () => {
  it('moves the project list to the folder Settings names, resolves relative paths, and never eagerly creates absent folders', async () => {
    const root = await makeTempDir();
    const workspaceDir = path.join(root, 'data');
    const promoDir = path.join(root, 'promo-projects');
    const srv = await createServerApp({ workspaceDir, modules: [] });
    try {
      const initial = (await (await srv.app.request('http://localhost/api/config')).json()) as Record<string, unknown>;
      expect(initial).toEqual({
        ok: true,
        configPath: path.join(workspaceDir, 'aus.config.json'),
        workspaceDir,
        projectsRoot: './projects',
        projectsDir: path.join(workspaceDir, 'projects'),
        projectsDirPinned: false,
      });

      const created = await srv.app.request('http://localhost/api/projects', {
        method: 'POST',
        ...jsonInit({ slug: 'default-cut', title: 'Default Cut' }),
      });
      expect(created.status).toBe(201);
      expect((await listProjects(srv.app)).map((p) => p.slug)).toEqual(['default-cut']);

      // Point to an absent absolute folder: server adopts it without creating it.
      const patchRes = await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: promoDir }),
      });
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toMatchObject({
        ok: true,
        projectsRoot: promoDir,
        projectsDir: promoDir,
        projectsDirPinned: false,
      });
      await expect(fs.stat(promoDir)).rejects.toThrow();
      expect(await listProjects(srv.app)).toEqual([]);
      await expect(fs.stat(promoDir)).rejects.toThrow();

      // Creating a project now writes into promoDir and lists resolved dirs under promoDir.
      const createdPromo = await srv.app.request('http://localhost/api/projects', {
        method: 'POST',
        ...jsonInit({ slug: 'promo-cut', title: 'Promo Cut' }),
      });
      expect(createdPromo.status).toBe(201);
      expect(await fs.readdir(promoDir)).toEqual(['promo-cut']);
      expect(await listProjects(srv.app)).toEqual([
        expect.objectContaining({ slug: 'promo-cut', title: 'Promo Cut', dir: path.join(promoDir, 'promo-cut') }),
      ]);

      // Relative folder resolves against workspaceDir; blank/null normalizes back to './projects'.
      const relRes = await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: 'alt-projects' }),
      });
      expect(relRes.status).toBe(200);
      expect(await relRes.json()).toMatchObject({
        projectsRoot: 'alt-projects',
        projectsDir: path.join(workspaceDir, 'alt-projects'),
      });
      await expect(fs.stat(path.join(workspaceDir, 'alt-projects'))).rejects.toThrow();

      const resetRes = await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: '   ' }),
      });
      expect(resetRes.status).toBe(200);
      expect(await resetRes.json()).toMatchObject({
        projectsRoot: './projects',
        projectsDir: path.join(workspaceDir, 'projects'),
      });
      expect((await listProjects(srv.app)).map((p) => p.slug)).toEqual(['default-cut']);

      // Original promo project was not moved or deleted.
      expect(await fs.readdir(promoDir)).toEqual(['promo-cut']);
    } finally {
      srv.dispose();
    }
  });

  it('persists atomically preserving unrelated aus.config.json keys and refuses malformed input or corrupt config', async () => {
    const workspaceDir = await makeTempDir();
    const configPath = path.join(workspaceDir, 'aus.config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ sampleRate: 44100, renderKeep: 4, ffmpegPath: '/usr/bin/ffmpeg' }, null, 2),
      'utf8',
    );
    const srv = await createServerApp({ workspaceDir, modules: [] });
    try {
      const renameSpy = vi.spyOn(fs, 'rename');
      const okRes = await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: './songs' }),
      });
      expect(okRes.status).toBe(200);
      expect(renameSpy).toHaveBeenCalledWith(expect.stringMatching(/aus\.config\.json\..*\.tmp$/), configPath);
      renameSpy.mockRestore();

      const saved = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>;
      expect(saved).toEqual({
        sampleRate: 44100,
        renderKeep: 4,
        ffmpegPath: '/usr/bin/ffmpeg',
        projectsRoot: './songs',
      });

      // Malformed / non-string / unknown-key / null-byte payloads are rejected with 400.
      expect((await srv.app.request('http://localhost/api/config', { method: 'PATCH', body: '{bad' })).status).toBe(400);
      expect((await srv.app.request('http://localhost/api/config', { method: 'PATCH', ...jsonInit({ projectsRoot: 42 }) })).status).toBe(400);
      expect((await srv.app.request('http://localhost/api/config', { method: 'PATCH', ...jsonInit({ projectsRoot: './a', extra: true }) })).status).toBe(400);
      expect((await srv.app.request('http://localhost/api/config', { method: 'PATCH', ...jsonInit({ projectsRoot: 'bad\0path' }) })).status).toBe(400);
    } finally {
      srv.dispose();
    }

    // Corrupt config at startup: PATCH must refuse with 400 and leave the file intact.
    const corruptWs = await makeTempDir();
    const corruptPath = path.join(corruptWs, 'aus.config.json');
    const brokenContent = '{ "sampleRate": -999, "unknownKey": true }';
    await fs.writeFile(corruptPath, brokenContent, 'utf8');
    const corruptSrv = await createServerApp({ workspaceDir: corruptWs, modules: [] });
    try {
      const refused = await corruptSrv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: './projects' }),
      });
      expect(refused.status).toBe(400);
      expect(await fs.readFile(corruptPath, 'utf8')).toBe(brokenContent);
    } finally {
      corruptSrv.dispose();
    }
  });

  it('keeps a pinned projects root immutable regardless of PATCH /api/config', async () => {
    const root = await makeTempDir();
    const workspaceDir = path.join(root, 'data');
    const pinnedDir = path.join(root, 'pinned-projects');
    const elsewhere = path.join(root, 'elsewhere');
    const srv = await createServerApp({ workspaceDir, pinnedProjectsRoot: pinnedDir, modules: [] });
    try {
      const getRes = await (await srv.app.request('http://localhost/api/config')).json();
      expect(getRes).toMatchObject({ projectsDir: pinnedDir, projectsDirPinned: true });

      const patchRes = await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: elsewhere }),
      });
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toMatchObject({
        projectsDir: pinnedDir,
        projectsDirPinned: true,
      });
      await expect(fs.stat(path.join(workspaceDir, 'aus.config.json'))).rejects.toThrow();
    } finally {
      srv.dispose();
    }
  });

  it('invalidates store caches, resets eventRelay watchers, follows storage reports, isolates synth engines, and captures preview root', async () => {
    const root = await makeTempDir();
    const workspaceDir = path.join(root, 'data');
    const rootA = path.join(workspaceDir, 'projects');
    const rootB = path.join(root, 'projects-b');

    const renderMod = createRenderDomain({ useWorkerThreads: false });
    const synthMod = createSynthDomain();
    const srv = await createServerApp({ workspaceDir, modules: [synthMod, renderMod] });
    // Separate backend pointed directly at rootA / rootB to simulate external edits for watcher tests.
    const extA = await createServerApp({ workspaceDir: path.join(root, 'ext-a'), pinnedProjectsRoot: rootA, modules: [] });
    const extB = await createServerApp({ workspaceDir: path.join(root, 'ext-b'), pinnedProjectsRoot: rootB, modules: [] });
    const releaseWatch = srv.eventRelay.retain('same');
    try {
      // 1. Create same-slug project in rootA with custom engine and cached media file.
      await srv.store.create('same', 'Folder A Title');
      await fs.mkdir(path.join(rootA, 'same', 'media'), { recursive: true });
      await fs.writeFile(path.join(rootA, 'same', 'media', 'a.wav'), Buffer.alloc(128));
      const engineDirA = path.join(rootA, 'same', 'engines');
      await fs.mkdir(engineDirA, { recursive: true });
      await fs.writeFile(
        path.join(engineDirA, 'folder_a_synth.engine.json'),
        JSON.stringify({
          kind: 'folder_a_synth',
          title: 'Folder A Synth',
          params: [{ path: 'amp.gain', type: 'number', min: 0, max: 1, default: 0.5 }],
          graph: {
            nodes: [
              { id: 'osc', type: 'osc.basic', params: { wave: { const: 'sine' }, level: { const: 0.5 } } },
              { id: 'out', type: 'vca', params: { gain: 'amp.gain' }, inputs: { in: 'osc' } },
            ],
            output: 'out',
          },
        }),
      );

      // Populate store doc/metadata cache, synth registry, and eventRelay baseline on rootA.
      expect((await (await srv.app.request('http://localhost/api/projects/same')).json()).title).toBe('Folder A Title');
      const enginesA = await srv.ctx.services['synth.engines']!.list('same');
      expect(enginesA.some((e) => e.kind === 'folder_a_synth')).toBe(true);
      const storageA = (await (await srv.app.request('http://localhost/api/storage')).json()) as {
        projects: Array<{ slug: string; media: number }>;
      };
      expect(storageA.projects.find((p) => p.slug === 'same')?.media).toBe(128);
      await srv.eventRelay.scanNow('same');

      // Seed same-slug project in rootB with different title and media size.
      await extB.store.create('same', 'Folder B Title');
      await fs.mkdir(path.join(rootB, 'same', 'media'), { recursive: true });
      await fs.writeFile(path.join(rootB, 'same', 'media', 'b.wav'), Buffer.alloc(256));

      // 2. Switch root live to rootB.
      const switched = await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: rootB }),
      });
      expect(switched.status).toBe(200);

      // Store docCache & metadataCache serve Folder B, not cached Folder A.
      expect(await listProjects(srv.app)).toEqual([
        expect.objectContaining({ slug: 'same', title: 'Folder B Title', dir: path.join(rootB, 'same') }),
      ]);
      expect((await (await srv.app.request('http://localhost/api/projects/same')).json()).title).toBe('Folder B Title');

      // Storage report follows rootB.
      const storageB = (await (await srv.app.request('http://localhost/api/storage')).json()) as {
        projects: Array<{ slug: string; media: number }>;
      };
      expect(storageB.projects.find((p) => p.slug === 'same')?.media).toBe(256);

      // Synth engine registry no longer leaks rootA's custom engine into rootB.
      const enginesB = await srv.ctx.services['synth.engines']!.list('same');
      expect(enginesB.some((e) => e.kind === 'folder_a_synth')).toBe(false);
      expect(await srv.ctx.services['synth.engines']!.get('folder_a_synth')).toBeUndefined();

      // Event relay re-baselined on rootB: external edit to rootA does NOT relay; edit to rootB DOES.
      await srv.eventRelay.scanNow('same');
      const seen: StudioEvent[] = [];
      const unsub = srv.events.onAny((ev) => seen.push(ev));
      try {
        await extA.store.applyOps('same', {
          expectedRevision: 0,
          actor: { kind: 'agent' },
          ops: [{ op: 'ask.add', question: 'Stale A?', selection: { kind: 'item', targetId: 'same' }, context: {}, capturedStill: null }],
        });
        await srv.eventRelay.scanNow('same');
        expect(seen.filter((e) => e.type === 'ask_created')).toHaveLength(0);

        await extB.store.applyOps('same', {
          expectedRevision: 0,
          actor: { kind: 'agent' },
          ops: [{ op: 'ask.add', question: 'Live B?', selection: { kind: 'item', targetId: 'same' }, context: {}, capturedStill: null }],
        });
        await srv.eventRelay.scanNow('same');
        expect(seen.some((e) => e.type === 'ask_created' && e.project === 'same')).toBe(true);
      } finally {
        unsub();
      }

      // 3. Preview render captures projectsRoot at queue time so switching mid-flight writes cache to original root.
      const ctrl = renderMod.getController!()!;
      let releaseRender!: () => void;
      const renderStarted = new Promise<void>((resolve) => {
        srv.ctx.services['render.renderProject'] = async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseRender = r;
          });
          return {
            mix: new Uint8Array([82, 73, 70, 70]),
            stems: [],
            durationSec: 1,
            loudnessLufs: -14,
            peakDbfs: -1,
          };
        };
      });
      const docB = await srv.store.get('same');
      const previewPromise = ctrl.getOrRenderPreview({ slug: 'same', doc: docB, barsKey: '1-2' });
      await renderStarted;

      // Switch back to rootA while preview for rootB is still in flight.
      await srv.app.request('http://localhost/api/config', {
        method: 'PATCH',
        ...jsonInit({ projectsRoot: rootA }),
      });
      releaseRender();
      await previewPromise;

      // Preview cache file must land in rootB (where it was queued), never in rootA.
      const expectedCacheRel = path.join('same', 'cache', 'preview', `rev-${docB.revision}-bars-1-2.wav`);
      await expect(fs.stat(path.join(rootB, expectedCacheRel))).resolves.toBeTruthy();
      await expect(fs.stat(path.join(rootA, expectedCacheRel))).rejects.toThrow();
    } finally {
      releaseWatch();
      srv.dispose();
      extA.dispose();
      extB.dispose();
    }
  });
});
