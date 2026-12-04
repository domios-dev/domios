import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';
import { createServerApp } from './app';
import { registerRenderLease, releaseRenderLease, withProjectFileLock } from './lock';
import { cleanupWorkspace, pruneStorage } from './storage';
import { prepareLaneCache, discardLaneCache } from '../src/domains/render/core/lane-buffer-cache';
import { defaultConfig } from './config';
import { addPin } from '../src/domains/render/core/contract-writer';

it('cleans orphan renders on startup but keeps pinned and leased data', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-orphans-'));
  try {
    for (const slug of ['orphan', 'pinned', 'leased']) {
      await fs.mkdir(path.join(ws, 'renders', slug, '1'), { recursive: true });
      await fs.mkdir(path.join(ws, 'projects', slug, 'cache', 'preview'), { recursive: true });
    }
    await fs.writeFile(path.join(ws, 'renders', 'pinned', 'pins.json'), JSON.stringify({pins:[{revision:1,by:'video-studio'}]}));
    await registerRenderLease(path.join(ws, 'projects', 'leased'), 1, 'live');
    const srv = await createServerApp({ workspaceDir: ws, modules: [] });
    try {
      await expect(fs.stat(path.join(ws, 'renders', 'orphan'))).rejects.toMatchObject({code:'ENOENT'});
      await expect(fs.stat(path.join(ws, 'projects', 'orphan', 'cache'))).rejects.toMatchObject({code:'ENOENT'});
      await expect(fs.stat(path.join(ws, 'renders', 'pinned', '1'))).resolves.toBeDefined();
      await expect(fs.stat(path.join(ws, 'renders', 'leased', '1'))).resolves.toBeDefined();
    } finally { srv.dispose(); await releaseRenderLease(path.join(ws, 'projects', 'leased'), 'live'); }
  } finally { await fs.rm(ws, { recursive:true, force:true }); }
});

it('removes project renders and cache while refusing pinned or leased projects', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-remove-'));
  const srv = await createServerApp({ workspaceDir: ws, modules: [] });
  try {
    for (const slug of ['normal', 'pinned', 'leased']) {
      await srv.store.create(slug);
      await fs.mkdir(path.join(ws, 'renders', slug, '1'), {recursive:true});
      await fs.mkdir(path.join(ws, 'projects', slug, 'cache'), {recursive:true});
    }
    await fs.writeFile(path.join(ws, 'renders', 'pinned', 'pins.json'), JSON.stringify({pins:[{revision:1,by:'video-studio'}]}));
    await registerRenderLease(srv.store.dir('leased'), 1, 'live');
    await expect(srv.store.remove('pinned')).rejects.toThrow();
    await expect(srv.store.remove('leased')).rejects.toThrow();
    await srv.store.remove('normal');
    await expect(fs.stat(path.join(ws, 'renders', 'normal'))).rejects.toMatchObject({code:'ENOENT'});
    await expect(fs.stat(path.join(ws, 'projects', 'normal'))).rejects.toMatchObject({code:'ENOENT'});
    await releaseRenderLease(srv.store.dir('leased'), 'live');
  } finally { srv.dispose(); await fs.rm(ws, { recursive:true, force:true }); }
});

it('storage reports categories and dry-run leaves retained candidates untouched', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-storage-'));
  const srv = await createServerApp({ workspaceDir: ws, modules: [] });
  try {
    await srv.store.create('demo');
    const root = path.join(ws, 'renders', 'demo');
    for (const rev of [1,2,3]) {
      await fs.mkdir(path.join(root, String(rev), 'stems'), {recursive:true});
      await fs.writeFile(path.join(root, String(rev), 'mix.wav'), 'abc');
      await fs.writeFile(path.join(root, String(rev), 'stems', 'a.wav'), '12');
    }
    await fs.mkdir(path.join(root, '1', 'analysis'), {recursive:true});
    await fs.writeFile(path.join(root, '1', 'analysis', 'entry.json'), '12345');
    await fs.mkdir(path.join(ws, 'projects', 'demo', 'cache', 'preview'), {recursive:true});
    await fs.writeFile(path.join(ws, 'projects', 'demo', 'cache', 'preview', 'a'), '1234');
    const report = await (await srv.app.request('/api/storage')).json() as { projects: Array<{slug:string;renders:number;stems:number;previews:number}> };
    expect(report.projects).toContainEqual({ slug:'demo', renders:9, stems:6, previews:4, lanes:0, analysis:5, media:0 });
    const dry = await (await srv.app.request('/api/storage/prune', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({dryRun:true})})).json() as {projects:Array<{prunedRenderRevisions:number[]}>};
    expect(dry.projects[0].prunedRenderRevisions).toEqual([1]);
    await expect(fs.stat(path.join(root, '1', 'mix.wav'))).resolves.toBeDefined();
  } finally { srv.dispose(); await fs.rm(ws, {recursive:true, force:true}); }
});


it('startup cleanup observes a pin committed while waiting for the project lock', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-pin-race-'));
  try {
    const config = defaultConfig(ws), slug = 'orphan';
    const projectDir = path.join(config.projectsRoot, slug);
    await fs.mkdir(path.join(config.renderRoot, slug, '1'), {recursive:true});
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    const pin = withProjectFileLock(projectDir, async () => {
      entered(); await gate;
      await addPin(config.renderRoot, slug, {revision:1, by:'video-studio'});
    }, {slug});
    await ready;
    const cleanup = cleanupWorkspace(config);
    release();
    await Promise.all([pin, cleanup]);
    await expect(fs.stat(path.join(config.renderRoot, slug, '1'))).resolves.toBeDefined();
  } finally { await fs.rm(ws, {recursive:true, force:true}); }
});

it('project deletion observes a lease registered while waiting for the project lock', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-lease-race-'));
  const srv = await createServerApp({workspaceDir:ws, modules:[]});
  try {
    await srv.store.create('leased');
    const projectDir = srv.store.dir('leased');
    await fs.mkdir(path.join(ws, 'renders', 'leased', '1'), {recursive:true});
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    const register = withProjectFileLock(projectDir, async () => {
      entered(); await gate;
      await fs.writeFile(path.join(projectDir, '.render-active.json'), JSON.stringify([{id:'race', pid:process.pid, revision:1, at:Date.now()}]));
    }, {slug:'leased'});
    await ready;
    const removal = srv.store.remove('leased');
    release();
    await register;
    await expect(removal).rejects.toThrow(/pinned or active/);
    await expect(fs.stat(path.join(ws, 'renders', 'leased', '1'))).resolves.toBeDefined();
  } finally { srv.dispose(); await fs.rm(ws, {recursive:true, force:true}); }
});

it('storage prune dry-run lists orphan paths without deleting them', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-prune-orphan-'));
  const srv = await createServerApp({workspaceDir:ws, modules:[]});
  try {
    const orphan = path.join(ws, 'renders', 'gone');
    await fs.mkdir(path.join(orphan, '1'), {recursive:true});
    const request = (dryRun:boolean) => srv.app.request('/api/storage/prune', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({dryRun})});
    const result = await (await request(true)).json() as {orphans:string[]};
    expect(result.orphans).toContain(orphan);
    await expect(fs.stat(orphan)).resolves.toBeDefined();
    expect((await request(false)).status).toBe(200);
    await expect(fs.stat(orphan)).rejects.toMatchObject({code:'ENOENT'});
  } finally { srv.dispose(); await fs.rm(ws, {recursive:true, force:true}); }
});

it('storage pruning preserves a live lane-cache stage', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-stage-prune-'));
  const srv = await createServerApp({ workspaceDir: ws, modules: [] });
  try {
    await srv.store.create('demo');
    const stage = (await prepareLaneCache(srv.store.dir('demo')))!;
    await fs.writeFile(path.join(stage, 'in-progress'), 'audio');
    await pruneStorage(defaultConfig(ws), false);
    expect(await fs.readFile(path.join(stage, 'in-progress'), 'utf8')).toBe('audio');
    await discardLaneCache(stage);
  } finally { srv.dispose(); await fs.rm(ws, {recursive:true, force:true}); }
});

it('project deletion refuses to remove an active lane-cache stage', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-stage-delete-'));
  const srv = await createServerApp({ workspaceDir: ws, modules: [] });
  try {
    await srv.store.create('demo');
    const stage = (await prepareLaneCache(srv.store.dir('demo')))!;
    await fs.writeFile(path.join(stage, 'in-progress'), 'audio');
    await expect(srv.store.remove('demo')).rejects.toMatchObject({code:'project_in_use'});
    expect(await fs.readFile(path.join(stage, 'in-progress'), 'utf8')).toBe('audio');
    await discardLaneCache(stage);
  } finally { srv.dispose(); await fs.rm(ws, {recursive:true, force:true}); }
});
