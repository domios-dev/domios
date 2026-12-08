import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createServerApp } from './app';
import { defaultConfig, defaultUserWorkspaceDir, loadConfig, parseWorkspaceArg } from './config';
import { discoverDomainModules, mountDomains } from './domains';
import { createEventBus } from './events';
import { createProjectStore } from './store';
import { createRenderDomain } from '../src/domains/render/server';
import { runMixKernelInWorker } from '../src/domains/render/core/contract-writer';
import type { DomainModule, ServerContext } from '../src/shared/contract';
import { Hono } from 'hono';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-server-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

it('registers every server domain module in the explicit registry', async () => {
  const base = path.resolve('src/domains');
  const entries = await fs.readdir(base, { withFileTypes: true });
  const domains = (await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    try { await fs.access(path.join(base, entry.name, 'server.ts')); return entry.name; } catch { return null; }
  }))).filter((entry): entry is string => entry !== null).sort();
  expect(discoverDomainModules().map((module) => module.id).sort()).toEqual(domains);
});

describe('config and workspace resolution', () => {
  it('parses --workspace, AUS_WORKSPACE, and per-user data dir fallback', () => {
    expect(parseWorkspaceArg(['--workspace', './foo'], {}, '/base')).toBe(path.resolve('/base', './foo'));
    expect(parseWorkspaceArg(['--workspace=/abs/bar'], {}, '/base')).toBe(path.resolve('/base', '/abs/bar'));
    expect(parseWorkspaceArg([], { AUS_WORKSPACE: './env-ws' }, '/base')).toBe(path.resolve('/base', './env-ws'));
    expect(parseWorkspaceArg([], {}, '/base')).toBe(defaultUserWorkspaceDir({}));
  });

  it('loads defaults when aus.config.json is absent and validates custom config', async () => {
    const dir = await makeTempDir();
    const def = await loadConfig(dir);
    expect(def.configValid).toBe(true);
    expect(def.config.sampleRate).toBe(48000);
    expect(def.config.autosaveIdleSec).toBe(2);
    expect(def.config.renderKeep).toBe(2);
    expect(def.config.projectsRoot).toBe(path.join(dir, 'projects'));
    expect(def.config.renderRoot).toBe(path.join(dir, 'renders'));

    await fs.writeFile(
      path.join(dir, 'aus.config.json'),
      JSON.stringify({ sampleRate: 44100, renderKeep: 3, renders: { keepUnpinned: 1 }, projectsRoot: 'custom-proj' }),
    );
    const custom = await loadConfig(dir);
    expect(custom.configValid).toBe(true);
    expect(custom.config.sampleRate).toBe(44100);
    expect(custom.config.renderKeep).toBe(1);
    expect(custom.config.projectsRoot).toBe(path.join(dir, 'custom-proj'));

    await fs.writeFile(path.join(dir, 'aus.config.json'), JSON.stringify({ sampleRate: -1 }));
    const invalid = await loadConfig(dir);
    expect(invalid.configValid).toBe(false);
    expect(invalid.configError).toBeTruthy();
  });
});

describe('domain discovery and duplicate op guard', () => {
  it('fails fast when two domain modules register the same op name', async () => {
    const dir = await makeTempDir();
    const config = defaultConfig(dir);
    const events = createEventBus();
    const services = {};
    const store = createProjectStore({ config, events, services });
    const ctx: ServerContext = { config, store, events, services };
    const api = new Hono();

    const modA: DomainModule = {
      id: 'library',
      ops: {
        'dup.op': { schema: z.object({ op: z.literal('dup.op') }), apply() {} },
      },
    };
    const modB: DomainModule = {
      id: 'arrange',
      ops: {
        'dup.op': { schema: z.object({ op: z.literal('dup.op') }), apply() {} },
      },
    };

    await expect(mountDomains(api, ctx, [modA, modB])).rejects.toThrow(/Duplicate op "dup\.op"/);
  });
});

describe('ops engine, store, schema, and undo', () => {
  const agent = { kind: 'agent' as const, tab: 't1', label: 'Tester' };
  const owner = { kind: 'owner' as const };

  it('debounces a burst of 20 edits into one autosave render', async () => {
    const dir = await makeTempDir();
    let timer: (() => void) | undefined;
    let delay = 0;
    let now = 0;
    let deadline = 0;
    const render = createRenderDomain({
      timers: {
        setTimeout(fn, ms) { timer = fn; delay = ms; deadline = now + ms; return fn; },
        clearTimeout(handle) { if (timer === handle) timer = undefined; },
        now: () => now,
      },
    });
    const modules = discoverDomainModules().filter((module) => module.id !== 'render');
    modules.push(render);
    const { app, store, events, dispose } = await createServerApp({ workspaceDir: dir, modules });
    let renders = 0;
    let renderStarted!: () => void;
    const started = new Promise<void>((resolve) => { renderStarted = resolve; });
    let renderFinished!: () => void;
    const finished = new Promise<void>((resolve) => { renderFinished = resolve; });
    events.on('render_started', () => { renders += 1; renderStarted(); });
    events.on('render_done', () => renderFinished());
    try {
      await store.create('burst');
      for (let revision = 0; revision < 20; revision += 1) {
        now = revision * 50;
        const res = await app.request('/api/projects/burst/ops', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedRevision: revision, actor: agent, ops: [{ op: 'project.set', bpm: 121 + revision, bars: 1 }] }),
        });
        expect(res.status).toBe(200);
      }
      expect(renders).toBe(0);
      expect(delay).toBe(2000);
      expect(now).toBe(950);
      expect(deadline).toBe(now + 2000);
      expect(timer).toBeDefined();
      now += 1999;
      expect(now).toBeLessThan(deadline);
      expect(renders).toBe(0);
      now += 1;
      timer!();
      await started;
      expect(renders).toBe(1);
      await finished;
    } finally {
      dispose();
    }
  });

  it('supersedes an autosave when an edit arrives during publication', async () => {
    const dir = await makeTempDir();
    let timer: (() => void) | undefined;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const firstStarted = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    const render = createRenderDomain({
      timers: {
        setTimeout(fn) { timer = fn; return fn; },
        clearTimeout(handle) { if (timer === handle) timer = undefined; },
        now: () => Date.now(),
      },
      beforeAutosavePublish: async () => {
        calls += 1;
        if (calls === 1) { entered(); await gate; }
      },
    });
    const modules = discoverDomainModules().filter((module) => module.id !== 'render');
    modules.push(render);
    const { app, store, events, dispose } = await createServerApp({ workspaceDir: dir, modules });
    const completed: number[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    events.on('render_done', (event) => {
      const { revision } = event as unknown as { revision: number };
      completed.push(revision);
      if (revision === 2) finish();
    });
    const edit = (revision: number, bpm: number) => app.request('/api/projects/burst/ops', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: revision, actor: agent, ops: [{ op: 'project.set', bpm, bars: 1 }] }),
    });
    try {
      await store.create('burst');
      expect((await edit(0, 121)).status).toBe(200);
      timer!();
      await firstStarted;
      expect((await edit(1, 122)).status).toBe(200);
      timer!();
      release();
      await finished;
      expect(completed).toEqual([2]);
    } finally {
      release();
      dispose();
    }
  }, 15000);

  async function setupProject() {
    const dir = await makeTempDir();
    const bundle = await createServerApp({ workspaceDir: dir });
    const createRes = await bundle.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'demo', title: 'Demo Song' }),
    });
    expect(createRes.status).toBe(201);
    return { dir, ...bundle };
  }

  it('applies ops while the render worker is actively rendering a snapshot', async () => {
    const dir = await makeTempDir();
    let markStarted!: () => void;
    let releaseKernel!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const kernelGate = new Promise<void>((resolve) => { releaseKernel = resolve; });
    const modules = discoverDomainModules().filter((module) => module.id !== 'render');
    modules.push(createRenderDomain({
      useWorkerThreads: false,
      kernelRunner: async (input) => {
        markStarted();
        await kernelGate;
        return runMixKernelInWorker(input);
      },
    }));
    const { app, store, dispose } = await createServerApp({ workspaceDir: dir, modules });
    const created = await app.request('/api/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'demo' }),
    });
    expect(created.status).toBe(201);
    try {
      const renderPromise = app.request('/api/projects/demo/render', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wait: true }),
      });
      await started;
      const request = app.request('/api/projects/demo/ops', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: agent,
          ops: [{ op: 'project.set', bpm: 121 }],
        }),
      });
      let timeout: ReturnType<typeof setTimeout>;
      const response = await Promise.race([
        request,
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('ops waited on active render')), 1000); }),
      ]).finally(() => clearTimeout(timeout!));
      expect(response.status).toBe(200);
      expect((await store.get('demo')).tempo.bpm).toBe(121);
      releaseKernel();
      expect((await renderPromise).status).toBe(200);
    } finally {
      releaseKernel();
      dispose();
    }
  });

  it('proves atomic batch, 409 revision_conflict, 403 owner_read_only, dry-run immutability, undo, and undo_conflict', async () => {
    const { app, store } = await setupProject();
    const projectFile = path.join(store.dir('demo'), 'head.json');

    // 1. Add a sample via ops (placeholder +0 -> smp1)
    const addRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        actor: agent,
        ops: [
          {
            op: 'sample.add',
            name: 'kick.wav',
            file: 'media/aaaaaaaaaaaa.wav',
            sha256: 'a'.repeat(64),
            durationSec: 1.0,
            sampleRate: 48000,
            channels: 2,
          },
        ],
      }),
    });
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as any;
    expect(addBody.revision).toBe(1);
    expect(addBody.newIds['+0']).toBe('smp1');
    expect(addBody.diff.added).toContain('smp1');
    const addEntryId = addBody.entryId as string;
    expect(addEntryId).toBeTruthy();

    const bytesAfterAdd = await fs.readFile(projectFile);

    // 2. Atomic batch: first op valid (project.set), second op bad (unknown sample id) -> nothing written, rev unchanged
    const badBatchRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: agent,
        ops: [
          { op: 'project.set', bpm: 140 },
          { op: 'sample.set', id: 'smp999', name: 'ghost' },
        ],
      }),
    });
    expect(badBatchRes.status).toBe(400);
    const badBatchBody = (await badBatchRes.json()) as any;
    expect(badBatchBody.error).toBe('op_invalid');
    expect(badBatchBody.refusals.length).toBe(1);
    expect(badBatchBody.refusals[0].index).toBe(1);
    expect(badBatchBody.refusals[0].rule).toBe('unknown_id');
    expect(Buffer.compare(await fs.readFile(projectFile), bytesAfterAdd)).toBe(0);
    expect((await store.get('demo')).revision).toBe(1);
    expect((await store.get('demo')).tempo.bpm).toBe(120);

    // 3. 409 revision_conflict with currentRevision
    const conflictRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        actor: agent,
        ops: [{ op: 'project.set', bpm: 128 }],
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as any;
    expect(conflictBody).toEqual({ error: 'revision_conflict', currentRevision: 1 });
    expect(Buffer.compare(await fs.readFile(projectFile), bytesAfterAdd)).toBe(0);

    // 4. 403 owner_read_only for owner actor on sample.rm
    const ownerRmRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: owner,
        ops: [{ op: 'sample.rm', id: 'smp1' }],
      }),
    });
    expect(ownerRmRes.status).toBe(403);
    const ownerRmBody = (await ownerRmRes.json()) as any;
    expect(ownerRmBody).toEqual({ error: 'owner_read_only', op: 'sample.rm' });
    expect(Buffer.compare(await fs.readFile(projectFile), bytesAfterAdd)).toBe(0);

    // 5. Dry-run leaves the project head bytes unchanged and revision unchanged
    const dryRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: agent,
        dryRun: true,
        ops: [
          { op: 'project.set', bpm: 132 },
          { op: 'slice.add', sampleId: 'smp1', startSec: 0, endSec: 0.5, name: 'First half' },
        ],
      }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as any;
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.revision).toBe(1);
    expect(dryBody.entryId).toBeNull();
    expect(dryBody.newIds['+1']).toBe('slc1');
    expect(Buffer.compare(await fs.readFile(projectFile), bytesAfterAdd)).toBe(0);

    // 6. Apply a second entry updating smp1 -> rev 2
    const renameRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: agent,
        ops: [{ op: 'sample.set', id: 'smp1', name: 'big-kick.wav' }],
      }),
    });
    expect(renameRes.status).toBe(200);
    const renameBody = (await renameRes.json()) as any;
    expect(renameBody.revision).toBe(2);
    const renameEntryId = renameBody.entryId as string;

    // 7. Undo conflict when undoing addEntryId because renameEntryId touched smp1 later
    const undoConflictRes = await app.request(`/api/projects/demo/ops/${addEntryId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 2, actor: agent }),
    });
    expect(undoConflictRes.status).toBe(409);
    const undoConflictBody = (await undoConflictRes.json()) as any;
    expect(undoConflictBody.error).toBe('undo_conflict');
    expect(undoConflictBody.ids).toContain('smp1');

    // 8. Undo latest entry (renameEntryId) restores previous name and bumps rev to 3
    const undoRes = await app.request(`/api/projects/demo/ops/${renameEntryId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 2, actor: agent }),
    });
    expect(undoRes.status).toBe(200);
    const undoBody = (await undoRes.json()) as any;
    expect(undoBody.revision).toBe(3);
    const docAfterUndo = await store.get('demo');
    expect(docAfterUndo.samples[0].name).toBe('kick.wav');

    // 9. GET /api/schema returns JSON Schema of document + registered ops
    const schemaRes = await app.request('/api/schema');
    expect(schemaRes.status).toBe(200);
    const schemaBody = (await schemaRes.json()) as any;
    expect(schemaBody.schema).toBe('aus.schema/1');
    expect(schemaBody.document.type).toBe('object');
    expect(schemaBody.ops['sample.add'].ownerAllowed).toBe(true);
    expect(schemaBody.ops['sample.rm'].ownerAllowed).toBe(false);

    // 10. snapshot returns 404 snapshot_missing when absent, and returns saved doc when present
    const missingSnap = await app.request('/api/projects/demo/snapshots/3');
    expect(missingSnap.status).toBe(404);
    expect(((await missingSnap.json()) as any).error).toBe('snapshot_missing');

    await fs.mkdir(path.join(store.dir('demo'), 'revisions'), { recursive: true });
    await fs.writeFile(
      path.join(store.dir('demo'), 'revisions', '3.json'),
      JSON.stringify(docAfterUndo),
    );
    const okSnap = await app.request('/api/projects/demo/snapshots/3');
    expect(okSnap.status).toBe(200);
    expect(((await okSnap.json()) as any).revision).toBe(3);

    // 11. Log lists entries newest-first
    const logRes = await app.request('/api/projects/demo/log?limit=10');
    expect(logRes.status).toBe(200);
    const logBody = (await logRes.json()) as any;
    expect(logBody.entries.length).toBe(3);
    expect(logBody.entries[0].revision).toBe(3);
  });

  it('never reuses undone IDs and does not corrupt unrelated items added later', async () => {
    const { app, store } = await setupProject();

    const r1 = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        actor: agent,
        ops: [
          {
            op: 'sample.add',
            name: 'one.wav',
            file: 'media/111111111111.wav',
            sha256: '1'.repeat(64),
            durationSec: 1.0,
            sampleRate: 48000,
            channels: 1,
          },
        ],
      }),
    });
    const b1 = (await r1.json()) as any;

    const r2 = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: agent,
        ops: [
          {
            op: 'sample.add',
            name: 'two.wav',
            file: 'media/222222222222.wav',
            sha256: '2'.repeat(64),
            durationSec: 1.0,
            sampleRate: 48000,
            channels: 1,
          },
        ],
      }),
    });
    expect(r2.status).toBe(200);

    // Undo first sample addition (non-conflicting with smp2)
    const undoR1 = await app.request(`/api/projects/demo/ops/${b1.entryId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 2, actor: agent }),
    });
    expect(undoR1.status).toBe(200);

    const doc = await store.get('demo');
    expect(doc.samples.map((s) => s.id)).toEqual(['smp2']);

    // Adding another sample allocates smp3 (never reuses smp1)
    const r3 = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 3,
        actor: agent,
        ops: [
          {
            op: 'sample.add',
            name: 'three.wav',
            file: 'media/333333333333.wav',
            sha256: '3'.repeat(64),
            durationSec: 1.0,
            sampleRate: 48000,
            channels: 1,
          },
        ],
      }),
    });
    const b3 = (await r3.json()) as any;
    expect(b3.newIds['+0']).toBe('smp3');
  });

  it('allows owner to undo own entries while refusing undo of agent and system entries with 403 owner_read_only', async () => {
    const { app, store } = await setupProject();
    const owner = { kind: 'owner' as const };
    const system = { kind: 'system' as const };

    // 1. Agent adds sample smp1 (rev 1)
    const agentRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        actor: agent,
        ops: [
          {
            op: 'sample.add',
            name: 'agent-kick.wav',
            file: 'media/aaaa11112222.wav',
            sha256: 'a'.repeat(64),
            durationSec: 1.0,
            sampleRate: 48000,
            channels: 1,
          },
        ],
      }),
    });
    expect(agentRes.status).toBe(200);
    const agentEntryId = ((await agentRes.json()) as any).entryId as string;

    // 2. System adds sample smp2 (rev 2)
    const sysRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        actor: system,
        ops: [
          {
            op: 'sample.add',
            name: 'sys-hat.wav',
            file: 'media/bbbb11112222.wav',
            sha256: 'b'.repeat(64),
            durationSec: 0.5,
            sampleRate: 48000,
            channels: 1,
          },
        ],
      }),
    });
    expect(sysRes.status).toBe(200);
    const sysEntryId = ((await sysRes.json()) as any).entryId as string;

    // 3. Owner adds sample smp3 (rev 3)
    const ownerRes = await app.request('/api/projects/demo/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 2,
        actor: owner,
        ops: [
          {
            op: 'sample.add',
            name: 'owner-bell.wav',
            file: 'media/cccc11112222.wav',
            sha256: 'c'.repeat(64),
            durationSec: 1.5,
            sampleRate: 48000,
            channels: 1,
          },
        ],
      }),
    });
    expect(ownerRes.status).toBe(200);
    const ownerEntryId = ((await ownerRes.json()) as any).entryId as string;

    // 4. Owner cannot undo agent entry -> 403 owner_read_only
    const undoAgentRes = await app.request(`/api/projects/demo/ops/${agentEntryId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 3, actor: owner }),
    });
    expect(undoAgentRes.status).toBe(403);
    expect(await undoAgentRes.json()).toEqual({ error: 'owner_read_only', op: 'undo' });

    // 5. Owner cannot undo system entry -> 403 owner_read_only
    const undoSysRes = await app.request(`/api/projects/demo/ops/${sysEntryId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 3, actor: owner }),
    });
    expect(undoSysRes.status).toBe(403);
    expect(await undoSysRes.json()).toEqual({ error: 'owner_read_only', op: 'undo' });

    // 6. Owner CAN undo own entry -> 200 OK, removes smp3, bumps revision to 4
    const undoOwnerRes = await app.request(`/api/projects/demo/ops/${ownerEntryId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 3, actor: owner }),
    });
    expect(undoOwnerRes.status).toBe(200);
    const undoOwnerBody = (await undoOwnerRes.json()) as any;
    expect(undoOwnerBody.revision).toBe(4);
    expect(undoOwnerBody.diff.removed).toContain('smp3');

    const docAfter = await store.get('demo');
    expect(docAfter.revision).toBe(4);
    expect(docAfter.samples.map((s) => s.id)).toEqual(['smp1', 'smp2']);
  });
});

describe('SSE event stream', () => {
  it('delivers ops_applied with new revision and changed ids to a connected SSE client', async () => {
    const dir = await makeTempDir();
    const { app } = await createServerApp({ workspaceDir: dir });

    let serverPort = 0;
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info: AddressInfo) => {
      serverPort = info.port;
    });

    await new Promise<void>((resolve) => {
      if (serverPort > 0) resolve();
      else server.once('listening', () => resolve());
    });

    const baseUrl = `http://127.0.0.1:${serverPort}`;
    const abort = new AbortController();

    try {
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: 'live-demo', title: 'Live' }),
      });

      const sseRes = await fetch(`${baseUrl}/api/events?project=live-demo`, {
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();

      // Wait for initial ': connected' comment to confirm subscription is live
      let buffer = '';
      while (!buffer.includes(': connected')) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }

      // Apply an ops batch with an explicit note
      const opsRes = await fetch(`${baseUrl}/api/projects/live-demo/ops`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', label: 'Composer' },
          note: 'Added snare one-shot for the chorus',
          ops: [
            {
              op: 'sample.add',
              name: 'snare.wav',
              file: 'media/abcdef123456.wav',
              sha256: 'c'.repeat(64),
              durationSec: 0.5,
              sampleRate: 48000,
              channels: 1,
            },
          ],
        }),
      });
      expect(opsRes.status).toBe(200);
      const opsBody = (await opsRes.json()) as any;
      expect(opsBody.summary).toBe('Added snare one-shot for the chorus');

      // Read until we receive the ops_applied SSE frame
      let parsedEvent: any = null;
      while (!parsedEvent) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            const payload = JSON.parse(dataLine.slice(6));
            if (payload.type === 'ops_applied') {
              parsedEvent = payload;
            }
          }
        }
      }

      expect(parsedEvent).toBeTruthy();
      expect(parsedEvent.project).toBe('live-demo');
      expect(parsedEvent.revision).toBe(1);
      expect(parsedEvent.diff.added).toContain('smp1');
      expect(parsedEvent.summary).toBe('Added snare one-shot for the chorus');

      // Apply a second ops batch without a note -> server derives a plain sentence using names, never ids
      const opsRes2 = await fetch(`${baseUrl}/api/projects/live-demo/ops`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 1,
          actor: { kind: 'agent', label: 'Composer' },
          ops: [{ op: 'project.set', bpm: 128 }],
        }),
      });
      expect(opsRes2.status).toBe(200);
      const opsBody2 = (await opsRes2.json()) as any;
      expect(opsBody2.summary).toBe('Set tempo to 128\u00a0BPM');
    } finally {
      abort.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
