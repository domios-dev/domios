import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from './app';
import { readHistory } from './changelog';
import { readProjectHead } from './project-locator.mjs';
import { defaultConfig, loadConfig } from './config';
import library from '../src/domains/library/server';

const exec = promisify(execFile);
const dirs: string[] = [];
async function tempDir() { const dir = await mkdtemp(path.join(os.tmpdir(), 'aus-history-test-')); dirs.push(dir); return dir; }
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

function indexEntry(start: number, length: number, revision: number): Buffer {
  const buf = Buffer.alloc(24); buf.writeBigUInt64LE(BigInt(start), 0); buf.writeBigUInt64LE(BigInt(length), 8); buf.writeBigUInt64LE(BigInt(revision), 16); return buf;
}

describe('indexed changelog', () => {
  it('loads undo retention and lane-cache budget together', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'aus.config.json'), JSON.stringify({ undoRetention: 7, cache: { laneBytes: 12345 } }));
    const loaded = await loadConfig(dir);
    expect(loaded.configValid).toBe(true);
    expect(loaded.config).toMatchObject({ undoRetention: 7, cache: { laneBytes: 12345 } });
  });

  it('reads only the requested indexed tail', async () => {
    const dir = await tempDir();
    const bad = Buffer.from('{not-json}\n');
    const good = Buffer.from(JSON.stringify({ entryId: 'e2_a', revision: 2, actor: { kind: 'agent' }, summary: 'ok', at: '', diff: { added: [], updated: [], removed: [] }, touchedIds: [] }) + '\n');
    await writeFile(path.join(dir, 'changelog.jsonl'), Buffer.concat([bad, good]));
    await writeFile(path.join(dir, 'changelog.idx'), Buffer.concat([indexEntry(0, bad.length, 1), indexEntry(bad.length, good.length, 2)]));
    await writeFile(path.join(dir, 'head.json'), JSON.stringify({revision:2,document:'project.2.json',docSha:'0'.repeat(64),historyLen:bad.length+good.length,historyIndexLen:48,undo:'undo.0',undoLen:0,undoIndexLen:0}));
    expect(await readHistory(dir, 1)).toMatchObject([{ entryId: 'e2_a' }]);
    await expect(readHistory(dir, 2)).rejects.toThrow();
  });

  it('retains the configured undo window and compacts its payload file', async () => {
    const dir = await tempDir();
    const config = { ...defaultConfig(dir), undoRetention: 2 };
    const app = await createServerApp({ config, modules: [library] });
    try {
      await app.store.create('demo', 'Before');
      const ids: string[] = [];
      for (let revision = 0; revision < 6; revision++) {
        const result = await app.store.applyOps('demo', { expectedRevision: revision, actor: { kind: 'agent' }, ops: [{ op: 'project.set', title: `Title ${revision + 1}` }] });
        ids.push(result.entryId!);
      }
      expect((await app.store.log('demo', 1))[0].revision).toBe(6);
      const head = await readProjectHead(app.store.dir('demo'));
      const lines = (await readFile(path.join(app.store.dir('demo'), `${head.undo}.jsonl`), 'utf8')).trim().split('\n');
      expect(lines.length).toBeLessThanOrEqual(4);
      await expect(app.store.undo('demo', ids[0], 6, { kind: 'agent' })).rejects.toMatchObject({ code: 'undo_expired' });
      await app.store.undo('demo', ids[5], 6, { kind: 'agent' });
      expect((await app.store.get('demo')).title).toBe('Title 5');
      expect(await app.store.log('demo', 20)).toHaveLength(7);
    } finally { app.dispose(); }
  });

  it('refuses an inconsistent index before changing the project', async () => {
    const dir = await tempDir();
    const app = await createServerApp({ workspaceDir: dir, modules: [library] });
    try {
      await app.store.create('demo', 'Before');
      await app.store.applyOps('demo', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [{ op: 'project.set', title: 'First' }] });
      const head = await readProjectHead(app.store.dir('demo'));
      await writeFile(path.join(app.store.dir('demo'), `${head.undo}.idx`), Buffer.alloc(0));
      await expect(app.store.applyOps('demo', { expectedRevision: 1, actor: { kind: 'agent' }, ops: [{ op: 'project.set', title: 'Second' }] })).rejects.toThrow();
      expect(await app.store.get('demo')).toMatchObject({ title: 'First', revision: 1 });
    } finally { app.dispose(); }
  });

  it('refuses legacy startup, refuses live migration, and migrates idempotently', async () => {
    const dir = await tempDir();
    const initial = await createServerApp({ workspaceDir: dir, modules: [library] });
    const doc = await initial.store.create('demo', 'Demo');
    const projectDir = initial.store.dir('demo');
    initial.dispose();
    await writeFile(path.join(projectDir, 'project.json'), JSON.stringify({ ...doc, revision: 4 }));
    await rm(path.join(projectDir, 'head.json'));
    const entries = Array.from({ length: 4 }, (_, i) => ({ entryId: `e${i + 1}_abc`, revision: i + 1, actor: { kind: 'agent' }, summary: `edit ${i + 1}`, at: '',
      ops: [], diff: { added: [], updated: [], removed: [] }, touchedIds: ['project'], patches: [], inversePatches: [], undoSteps: [] }));
    await writeFile(path.join(projectDir, 'changelog.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    await rm(path.join(projectDir, 'changelog.idx'));
    await expect(createServerApp({ workspaceDir: dir, modules: [library] })).rejects.toThrow('generation migration');
    const health = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
    const address = health.address(); if (!address || typeof address === 'string') throw new Error('No health port');
    const url = `http://127.0.0.1:${address.port}/api/health`;
    const args = [path.resolve('scripts/migrate-changelogs.mjs'), '--workspace', dir, '--health-url', url, '--undo-retention', '2'];
    try { await expect(exec(process.execPath, args)).rejects.toThrow('Backend health endpoint answered'); }
    finally { await new Promise<void>((resolve) => health.close(() => resolve())); }
    await exec(process.execPath, args);
    const names = ['changelog.jsonl', 'changelog.idx', 'undo.jsonl', 'undo.idx'];
    const before = await Promise.all(names.map((name) => readFile(path.join(projectDir, name))));
    await exec(process.execPath, args);
    const after = await Promise.all(names.map((name) => readFile(path.join(projectDir, name))));
    expect(after).toEqual(before);
    expect(before[1].length).toBe(4 * 24);
    expect(before[3].length).toBe(2 * 24);
    const latestDir = path.join(dir,'renders','demo');
    await mkdir(latestDir, {recursive:true});
    const latest = Buffer.from(JSON.stringify({schema:'video-link',revision:4}) + '\n');
    await writeFile(path.join(latestDir,'latest.json'), latest);
    const generationArgs = [path.resolve('scripts/migrate-project-generations.mjs'), '--projects-root', path.join(dir,'projects'), '--health-url', url, '--apply'];
    await exec(process.execPath, generationArgs);
    expect((await exec(process.execPath, generationArgs)).stdout).toContain('Migrated 0 projects');
    expect(await readFile(path.join(latestDir,'latest.json'))).toEqual(latest);
    const migrated = await createServerApp({ workspaceDir: dir, modules: [library] });
    try { expect((await migrated.store.log('demo', 1))[0].entryId).toBe('e4_abc'); }
    finally { migrated.dispose(); }
  });
});

it('rejects a head and document revision without a matching history revision', async () => {
  const dir = await tempDir();
  const app = await createServerApp({ workspaceDir: dir, modules: [library] });
  const doc = await app.store.create('demo', 'Before');
  const projectDir = app.store.dir('demo');
  app.dispose();
  const raw = Buffer.from(JSON.stringify({...doc, revision:1, title:'Unlogged'}));
  const head = await readProjectHead(projectDir);
  head.revision = 1; head.document = 'project.1.json'; head.docSha = createHash('sha256').update(raw).digest('hex');
  await writeFile(path.join(projectDir, head.document), raw);
  await writeFile(path.join(projectDir, 'head.json'), JSON.stringify(head));
  await expect(createServerApp({ workspaceDir: dir, modules: [library] })).rejects.toThrow(/revision history/i);
});

it('generation cutover refuses an already-unlogged project revision', async () => {
  const dir=await tempDir(), root=path.join(dir,'projects'), project=path.join(root,'demo');
  await mkdir(project,{recursive:true});
  const raw=JSON.stringify({slug:'demo',revision:1,title:'Unlogged'});
  await writeFile(path.join(project,'project.json'),raw);
  const server=createServer();
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address(); if(!address || typeof address==='string') throw new Error('No port');
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  const args=[path.resolve('scripts/migrate-project-generations.mjs'),'--projects-root',root,'--health-url',`http://127.0.0.1:${address.port}/api/health`,'--apply'];
  await expect(exec(process.execPath,args)).rejects.toThrow(/revisions do not match/);
  expect(await readFile(path.join(project,'project.json'),'utf8')).toBe(raw);
  await expect(readFile(path.join(project,'head.json'))).rejects.toMatchObject({code:'ENOENT'});
});
