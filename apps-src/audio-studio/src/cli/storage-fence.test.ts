import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { registerWriter, withMigrationFence } from './storage-fence.mjs';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() { const root = await mkdtemp(path.join(tmpdir(), 'aus-fence-')); roots.push(root); const source = path.join(root, 'storage'); const writers = `${source}.aus-fence/writers`; await mkdir(writers, { recursive: true }); return { source, writers }; }
async function token(writers: string, pid: number, instanceId?: string, url?: string) {
  await writeFile(path.join(writers, `${pid}-test.json`), JSON.stringify({ pid, instanceId, url }));
}
async function health(instanceId: string) {
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, instanceId })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No address');
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

it('reclaims a killed process token on writer acquisition and logs it', async () => {
  const { source, writers } = await fixture();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (!child.pid) throw new Error('Child did not start');
  const pid = child.pid;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill(); await exited;
  await token(writers, pid);
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const release = await registerWriter(source);
  expect(log).toHaveBeenCalledWith(expect.stringContaining(`PID ${pid}`));
  expect(await readdir(writers)).toHaveLength(1);
  await release();
});

it('blocks a matching live writer and keeps a live but unreachable token', async () => {
  const { source, writers } = await fixture(); const service = await health('actual');
  try {
    await token(writers, process.pid, 'actual', service.url);
    await expect(withMigrationFence(source, async () => {})).rejects.toThrow(`PID ${process.pid}`);
    await service.close();
    await expect(withMigrationFence(source, async () => {})).rejects.toThrow(`PID ${process.pid}`);
    expect(await readdir(writers)).toHaveLength(1);
  } finally { if (service) await service.close().catch(() => {}); }
});

it('reclaims a reused PID whose health instance differs on migration', async () => {
  const { source, writers } = await fixture(); const service = await health('new-instance');
  try {
    await token(writers, process.pid, 'old-instance', service.url);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(withMigrationFence(source, async () => 'ok')).resolves.toBe('ok');
    expect(await readdir(writers)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`PID ${process.pid}`));
  } finally { await service.close(); }
});

it('records the backend identity after listening and blocks migration during startup', async () => {
  const { source } = await fixture(); const service = await health('backend-id');
  try {
    const release = await registerWriter(source, 'backend-id');
    await expect(withMigrationFence(source, async () => {})).rejects.toThrow(`PID ${process.pid}`);
    await release.activate(service.url);
    await expect(withMigrationFence(source, async () => {})).rejects.toThrow(`PID ${process.pid}`);
    await release();
    await expect(withMigrationFence(source, async () => 'ok')).resolves.toBe('ok');
  } finally { await service.close(); }
});
