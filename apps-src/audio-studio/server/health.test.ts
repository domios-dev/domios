import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from './app';
import { defaultConfig } from './config';

const tempDirs: string[] = [];
const originalHostDataDir = process.env.DOMIOS_APP_DATA_DIR;

afterEach(async () => {
  if (originalHostDataDir === undefined) {
    delete process.env.DOMIOS_APP_DATA_DIR;
  } else {
    process.env.DOMIOS_APP_DATA_DIR = originalHostDataDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('/api/health hostDataDir', () => {
  it('exposes process.env.DOMIOS_APP_DATA_DIR as hostDataDir without changing workspaceDir', async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-health-'));
    tempDirs.push(ws);
    const srv = await createServerApp({ workspaceDir: ws, modules: [] });
    try {
      delete process.env.DOMIOS_APP_DATA_DIR;
      const unsetRes = await srv.app.request('http://localhost/api/health');
      expect(unsetRes.status).toBe(200);
      expect(await unsetRes.json()).toMatchObject({
        ok: true,
        workspaceDir: ws,
        hostDataDir: null,
      });

      const hostDir = path.join(ws, 'host-data');
      process.env.DOMIOS_APP_DATA_DIR = hostDir;
      const setRes = await srv.app.request('http://localhost/api/health');
      expect(setRes.status).toBe(200);
      expect(await setRes.json()).toMatchObject({
        ok: true,
        workspaceDir: ws,
        hostDataDir: hostDir,
      });
    } finally {
      srv.dispose();
    }
  });
});

describe('export capabilities and project list metadata', () => {
  it('gates FLAC/MP3 on a usable ffmpeg and lists each project with its folder and mtime', async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-export-caps-'));
    tempDirs.push(ws);
    const config = { ...defaultConfig(ws), ffmpegPath: path.join(ws, 'missing-ffmpeg') };
    const srv = await createServerApp({ workspaceDir: ws, config });
    try {
      const health = await (await srv.app.request('http://localhost/api/health')).json() as { exportCapabilities: unknown };
      expect(health.exportCapabilities).toEqual({ wav: true, flac: false, mp3: false, stems: true, midi: true });

      const created = await srv.app.request('http://localhost/api/projects', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'demo' }),
      });
      expect(created.status).toBeLessThan(300);
      const flac = await srv.app.request('http://localhost/api/projects/demo/export', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ out: 'mix.flac', format: 'flac' }),
      });
      expect(flac.status).toBe(422);
      expect(await flac.json()).toMatchObject({ error: 'format_unavailable', format: 'flac', message: expect.stringContaining('ffmpeg') });
      await expect(fs.access(path.join(ws, 'mix.flac'))).rejects.toThrow();

      const before = Date.now();
      const { projects } = await (await srv.app.request('http://localhost/api/projects')).json() as { projects: Array<{ slug: string; updatedAt: number; dir: string }> };
      const demo = projects.find((project) => project.slug === 'demo')!;
      expect(demo.dir).toBe(path.resolve(config.projectsRoot, 'demo'));
      expect(Number.isFinite(demo.updatedAt) && demo.updatedAt <= before + 1000 && demo.updatedAt > before - 60_000).toBe(true);
    } finally {
      srv.dispose();
    }
  });
});
