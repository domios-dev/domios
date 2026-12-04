import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from './app';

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
