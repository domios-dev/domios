import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StudioEvent } from '../src/shared/contract';
import libraryDomain from '../src/domains/library/server';
import { encodeWav } from '../src/domains/render/core/wav';
import {
  addPin,
  pruneRendersAndSnapshots,
  readLatestManifest,
  writeContractRender,
  writeSavedSnapshot,
} from '../src/domains/render/core/contract-writer';
import { createRenderDomain } from '../src/domains/render/server';
import { createServerApp } from './app';
import { ProjectBusyError, registerRenderLease, releaseRenderLease, withProjectFileLock } from './lock';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-multi-backend-'));
  tempDirs.push(dir);
  return dir;
}

function makeSilentRenderOutput() {
  const wav = encodeWav([new Float64Array(4), new Float64Array(4)], 48000, 24);
  return {
    mix: wav,
    stems: [{ name: 'lead', lane: 'lane1', wav }],
    durationSec: 1.0,
    loudnessLufs: -18,
    peakDbfs: -6,
  };
}

function waitForEvent(
  events: StudioEvent[],
  predicate: (ev: StudioEvent) => boolean,
  trigger?: () => Promise<void>,
  timeoutMs = 5_000,
): Promise<StudioEvent> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = async () => {
      const found = events.find(predicate);
      if (found) {
        resolve(found);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for event; received: ${events.map((e) => e.type).join(', ')}`));
        return;
      }
      if (trigger) {
        await trigger().catch(() => {});
      }
      setTimeout(() => void check(), 30);
    };
    void check();
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Multi-backend shared workspace safety', () => {
  it('serializes simultaneous applyOps across two independent server instances without lost updates or duplicate revisions', async () => {
    const ws = await makeTempWorkspace();
    const srvA = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    const srvB = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      await srvA.store.create('race-proj', 'Race project');

      const postOp = async (srv: typeof srvA, bpm: number, label: string) => {
        const res = await srv.app.request('/api/projects/race-proj/ops', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedRevision: 0,
            actor: { kind: 'agent', label },
            ops: [{ op: 'project.set', bpm }],
          }),
        });
        return { status: res.status, body: await res.json() };
      };

      const [rA, rB] = await Promise.all([postOp(srvA, 128, 'A'), postOp(srvB, 144, 'B')]);
      const statuses = [rA.status, rB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const conflict = rA.status === 409 ? rA.body : rB.body;
      expect(conflict).toMatchObject({ error: 'revision_conflict', currentRevision: 1 });

      const winnerBpm = rA.status === 200 ? 128 : 144;
      const docOnA = await srvA.store.get('race-proj');
      const docOnB = await srvB.store.get('race-proj');
      expect(docOnA.revision).toBe(1);
      expect(docOnB.revision).toBe(1);
      expect(docOnA.tempo.bpm).toBe(winnerBpm);
      expect(docOnB.tempo.bpm).toBe(winnerBpm);

      const log = await srvA.store.log('race-proj', 10);
      expect(log).toHaveLength(1);
      expect(log[0].revision).toBe(1);
    } finally {
      srvA.dispose();
      srvB.dispose();
    }
  });

  it('keeps cached project metadata fresh across backends and supports ETags', async () => {
    const ws = await makeTempWorkspace();
    const a = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    const b = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      await a.store.create('cached', 'Before');
      const firstDoc = await b.app.request('/api/projects/cached');
      const docTag = firstDoc.headers.get('etag')!;
      const firstList = await b.app.request('/api/projects');
      const listTag = firstList.headers.get('etag')!;
      expect((await b.app.request('/api/projects/cached', { headers: { 'If-None-Match': docTag } })).status).toBe(304);
      expect((await b.app.request('/api/projects', { headers: { 'If-None-Match': listTag } })).status).toBe(304);
      const copy = await b.store.get('cached'); copy.title = 'Local mutation';
      expect((await b.store.get('cached')).title).toBe('Before');
      await a.store.applyOps('cached', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [{ op: 'project.set', title: 'After' }] });
      const changed = await b.app.request('/api/projects/cached', { headers: { 'If-None-Match': docTag } });
      expect(changed.status).toBe(200);
      expect(await changed.json()).toMatchObject({ title: 'After', revision: 1 });
      const list = await b.app.request('/api/projects', { headers: { 'If-None-Match': listTag } });
      expect(list.status).toBe(200);
      expect(await list.json()).toMatchObject({ projects: [{ slug: 'cached', title: 'After', revision: 1 }] });
      await a.store.remove('cached');
      await a.store.create('cached', 'Recreated');
      const recreated = await b.app.request('/api/projects/cached', { headers: { 'If-None-Match': docTag } });
      expect(recreated.status).toBe(200);
      expect(await recreated.json()).toMatchObject({ title: 'Recreated', revision: 0 });
    } finally { a.dispose(); b.dispose(); }
  });

  it('returns 503 project_busy on lock contention and recovers stale locks (dead PID or >30s old)', async () => {
    const ws = await makeTempWorkspace();
    const srv = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      await srv.store.create('lock-proj', 'Lock project');
      const projDir = srv.store.dir('lock-proj');
      const lockPath = path.join(projDir, '.lock');

      // 1. Live lock held by active PID -> bounded timeout throws ProjectBusyError and HTTP returns 503
      await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8');
      await expect(
        withProjectFileLock(projDir, async () => 'never', { timeoutMs: 80, slug: 'lock-proj' }),
      ).rejects.toBeInstanceOf(ProjectBusyError);
      const busyRes = await srv.app.request('/api/projects/lock-proj/ops', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', label: 'busy-check' },
          ops: [{ op: 'project.set', bpm: 122 }],
        }),
      });
      expect(busyRes.status).toBe(503);
      expect(await busyRes.json()).toEqual({
        error: 'project_busy',
        message: 'Project "lock-proj" is busy in another process; retry shortly.',
      });

      // 2. Stale lock with dead PID -> recovered automatically
      await fs.writeFile(lockPath, JSON.stringify({ pid: 999_999_999, at: Date.now() }) + '\n', 'utf8');
      const recoveredDeadPid = await withProjectFileLock(projDir, async () => 'ok-dead-pid', {
        timeoutMs: 200,
        slug: 'lock-proj',
      });
      expect(recoveredDeadPid).toBe('ok-dead-pid');

      // 3. Stale lock older than 30s (even with live PID) -> recovered automatically
      await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 45_000 }) + '\n', 'utf8');
      const res = await srv.app.request('/api/projects/lock-proj/ops', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', label: 'recovery' },
          ops: [{ op: 'project.set', bpm: 130 }],
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.revision).toBe(1);
    } finally {
      srv.dispose();
    }
  });

  it('keeps latest.json monotonic and protects revisions being rendered by another process from pruning', async () => {
    const ws = await makeTempWorkspace();
    const srv = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      const doc = await srv.store.create('render-proj', 'Render project');
      const projDir = srv.store.dir('render-proj');
      const renderRoot = srv.loadedConfig.config!.renderRoot;
      const out = makeSilentRenderOutput();

      // Save snapshots for rev 1, 3, 5
      await writeSavedSnapshot(projDir, { ...doc, revision: 1 }, 'test');
      await writeSavedSnapshot(projDir, { ...doc, revision: 3 }, 'test');
      await writeSavedSnapshot(projDir, { ...doc, revision: 5 }, 'test');

      // Newer rev 5 finishes first, then older rev 3 finishes second -> latest.json must remain rev 5
      await writeContractRender({
        renderRoot,
        projectDir: projDir,
        slug: 'render-proj',
        revision: 5,
        sampleRate: 48000,
        bitDepth: 24,
        output: out,
      });
      await writeContractRender({
        renderRoot,
        projectDir: projDir,
        slug: 'render-proj',
        revision: 3,
        sampleRate: 48000,
        bitDepth: 24,
        output: out,
      });

      const latest = await readLatestManifest(renderRoot, 'render-proj');
      expect(latest?.revision).toBe(5);

      // Register active render lease on rev 1 (simulating another backend rendering rev 1)
      await writeContractRender({
        renderRoot,
        projectDir: projDir,
        slug: 'render-proj',
        revision: 1,
        sampleRate: 48000,
        bitDepth: 24,
        output: out,
      });
      await registerRenderLease(projDir, 1, 'other-proc-lease');
      try {
        const pruneRes = await pruneRendersAndSnapshots({
          renderRoot,
          projectDir: projDir,
          slug: 'render-proj',
          renderKeep: 1,
        });
        expect(pruneRes.keptRevisions).toContain(1);
        expect(pruneRes.keptRevisions).toContain(5);
        expect(pruneRes.prunedRenderRevisions).toContain(3);
        expect(pruneRes.prunedRenderRevisions).not.toContain(1);
      } finally {
        await releaseRenderLease(projDir, 'other-proc-lease');
      }
    } finally {
      srv.dispose();
    }
  });

  it('retains the newest unpinned revisions in addition to video pins and active leases', async () => {
    const ws = await makeTempWorkspace();
    const srv = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      await srv.store.create('retention', 'Retention');
      const projectDir = srv.store.dir('retention');
      const renderRoot = srv.loadedConfig.config.renderRoot;
      for (const revision of [1, 2, 3, 4, 5, 6]) {
        await writeContractRender({ renderRoot, projectDir, slug: 'retention', revision, sampleRate: 48000, bitDepth: 24, output: makeSilentRenderOutput() });
      }
      await addPin(renderRoot, 'retention', { revision: 5, by: 'video-studio' });
      await registerRenderLease(projectDir, 2, 'active');
      try {
        const result = await pruneRendersAndSnapshots({ renderRoot, projectDir, slug: 'retention', renderKeep: 2 });
        expect(result.keptRevisions).toEqual([2, 4, 5, 6]);
        expect(result.prunedRenderRevisions).toEqual([1, 3]);
      } finally {
        await releaseRenderLease(projectDir, 'active');
      }
    } finally { srv.dispose(); }
  });

  it('strips stems from kept revisions except the latest, pinned and actively rendering ones', async () => {
    const ws = await makeTempWorkspace();
    const srv = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      await srv.store.create('diet', 'Diet');
      const projectDir = srv.store.dir('diet');
      const renderRoot = srv.loadedConfig.config.renderRoot;
      const tone = encodeWav([Float64Array.from({ length: 480 }, (_, i) => Math.sin(i / 7) * 0.5), new Float64Array(480)], 48000, 24);
      for (const revision of [1, 2, 3, 4]) {
        await writeContractRender({ renderRoot, projectDir, slug: 'diet', revision, sampleRate: 48000, bitDepth: 24, output: { ...makeSilentRenderOutput(), stems: [{ name: 'lead', lane: 'lane1', wav: tone }] } });
      }
      await addPin(renderRoot, 'diet', { revision: 1, by: 'owner' });
      await registerRenderLease(projectDir, 2, 'active');
      const stemsOf = (revision: number) => path.join(renderRoot, 'diet', String(revision), 'stems');
      try {
        const dry = await pruneRendersAndSnapshots({ renderRoot, projectDir, slug: 'diet', renderKeep: 5, dryRun: true });
        expect(dry.strippedStemRevisions).toEqual([3]);
        await expect(fs.access(stemsOf(3))).resolves.toBeUndefined();
        const result = await pruneRendersAndSnapshots({ renderRoot, projectDir, slug: 'diet', renderKeep: 5 });
        expect(result.keptRevisions).toEqual([1, 2, 3, 4]);
        expect(result.strippedStemRevisions).toEqual([3]);
      } finally {
        await releaseRenderLease(projectDir, 'active');
      }
      await expect(fs.access(stemsOf(3))).rejects.toMatchObject({ code: 'ENOENT' });
      const manifest = JSON.parse(await fs.readFile(path.join(renderRoot, 'diet', '3', 'render.json'), 'utf8')) as { stems: unknown[] };
      expect(manifest.stems).toEqual([]);
      for (const revision of [1, 2, 4]) await expect(fs.access(path.join(stemsOf(revision), 'lead.wav'))).resolves.toBeUndefined();
    } finally { srv.dispose(); }
  });

  it('does not rewrite a pinned revision when another renderer publishes it', async () => {
    const ws = await makeTempWorkspace();
    const srv = await createServerApp({ workspaceDir: ws, modules: [libraryDomain] });
    try {
      await srv.store.create('pinned');
      const projectDir = srv.store.dir('pinned'), renderRoot = srv.loadedConfig.config.renderRoot;
      const params = {renderRoot, projectDir, slug:'pinned', revision:1, sampleRate:48000, bitDepth:24 as const};
      await writeContractRender({...params, output:makeSilentRenderOutput()});
      await addPin(renderRoot, 'pinned', {revision:1, by:'video-studio'});
      const file = path.join(renderRoot, 'pinned', '1', 'mix.wav');
      const original = await fs.readFile(file);
      const different = makeSilentRenderOutput();
      different.mix = encodeWav([new Float64Array([0.5]), new Float64Array([0.5])], 48000, 24);
      await writeContractRender({...params, output:different});
      expect(await fs.readFile(file)).toEqual(original);
    } finally { srv.dispose(); }
  });

  it('relays ops_applied, project_saved, and render_done across two server instances on one workspace without duplicating local events', async () => {
    const ws = await makeTempWorkspace();
    const renderModA = createRenderDomain({ useWorkerThreads: false });
    const renderModB = createRenderDomain({ useWorkerThreads: false });
    const srvA = await createServerApp({ workspaceDir: ws, modules: [libraryDomain, renderModA] });
    const srvB = await createServerApp({ workspaceDir: ws, modules: [libraryDomain, renderModB] });

    const seenOnB: StudioEvent[] = [];
    const seenOnA: StudioEvent[] = [];
    const unsubB = srvB.events.onAny((ev) => seenOnB.push(ev));
    const unsubA = srvA.events.onAny((ev) => seenOnA.push(ev));

    try {
      await srvA.store.create('relay-proj', 'Relay project');

      // Retain watcher on B (as GET /api/events?project=relay-proj does) and establish baseline
      const releaseB = srvB.eventRelay.retain('relay-proj');
      const releaseA = srvA.eventRelay.retain('relay-proj');
      try {
        await srvB.eventRelay.scanNow('relay-proj');
        await srvA.eventRelay.scanNow('relay-proj');

        // 1. Apply op on A -> B must receive relayed ops_applied; A must receive it exactly once (not duplicated)
        const opRes = await srvA.app.request('/api/projects/relay-proj/ops', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedRevision: 0,
            actor: { kind: 'agent', label: 'from-A' },
            ops: [{ op: 'project.set', bpm: 135 }],
          }),
        });
        expect(opRes.status).toBe(200);
        const opBody = await opRes.json();

        const relayedOp = await waitForEvent(
          seenOnB,
          (e) => e.type === 'ops_applied' && e.entryId === opBody.entryId,
          () => srvB.eventRelay.scanNow('relay-proj'),
        );
        expect(relayedOp).toMatchObject({
          type: 'ops_applied',
          project: 'relay-proj',
          revision: 1,
          entryId: opBody.entryId,
          patches: expect.arrayContaining([expect.objectContaining({ op: 'replace', path: ['tempo', 'bpm'], value: 135 })]),
        });

        await srvA.eventRelay.scanNow('relay-proj');
        const opsOnA = seenOnA.filter((e) => e.type === 'ops_applied' && e.entryId === opBody.entryId);
        expect(opsOnA).toHaveLength(1);

        const ask = await srvA.store.applyOps('relay-proj', { expectedRevision: 1, actor: { kind: 'owner' }, ops: [{ op: 'ask.add', question: 'Why?', context: {}, capturedStill: null, selection: { kind: 'item', targetId: 'project' } }] });
        expect(ask.revision).toBe(1);
        await waitForEvent(seenOnB, e => e.type === 'ask_created' && e.askId === 'ask1', () => srvB.eventRelay.scanNow('relay-proj'));
        await waitForEvent(seenOnB, e => e.type === 'asks_changed', () => srvB.eventRelay.scanNow('relay-proj'));
        await srvA.store.applyOps('relay-proj', { expectedRevision: 1, actor: { kind: 'agent' }, ops: [{ op: 'ask.reply', id: 'ask1', text: 'Because' }] });
        expect((await srvB.store.getAsks('relay-proj'))[0].replies[0].text).toBe('Because');
        expect((await srvB.store.get('relay-proj')).revision).toBe(1);

        // 2. Save + render on A -> B must receive project_saved and render_done
        const saveRes = await srvA.app.request('/api/projects/relay-proj/save', { method: 'POST' });
        expect(saveRes.status).toBe(200);

        const relayedSave = await waitForEvent(
          seenOnB,
          (e) => e.type === 'project_saved' && e.revision === 1,
          () => srvB.eventRelay.scanNow('relay-proj'),
        );
        expect(relayedSave).toMatchObject({ type: 'project_saved', project: 'relay-proj', revision: 1 });

        const relayedRender = await waitForEvent(
          seenOnB,
          (e) => e.type === 'render_done' && e.revision === 1,
          () => srvB.eventRelay.scanNow('relay-proj'),
        );
        expect(relayedRender).toMatchObject({ type: 'render_done', project: 'relay-proj', revision: 1 });
      } finally {
        releaseB();
        releaseA();
      }
    } finally {
      unsubB();
      unsubA();
      renderModA.getController?.()?.dispose();
      renderModB.getController?.()?.dispose();
      srvA.dispose();
      srvB.dispose();
    }
  });
});
