import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createServerApp } from './app';

it('stores validated project state by atomic rename', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-ui-state-'));
  const server = await createServerApp({ workspaceDir: ws, modules: [] });
  try {
    await server.store.create('beta');
    const put = (lastProject: unknown) => server.app.request('/api/ui-state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lastProject }) });
    expect(await (await server.app.request('/api/ui-state')).json()).toEqual({ lastProject: null });
    expect((await put('../bad')).status).toBe(400);
    expect((await put('missing')).status).toBe(404);
    const rename = vi.spyOn(fs, 'rename');
    expect((await put('beta')).status).toBe(200);
    expect(rename).toHaveBeenCalledWith(expect.stringMatching(/ui-state\.json\..*\.tmp$/), path.join(ws, 'ui-state.json'));
    expect(await (await server.app.request('/api/ui-state')).json()).toEqual({ lastProject: 'beta' });
    expect(JSON.parse(await fs.readFile(path.join(ws, 'ui-state.json'), 'utf8'))).toEqual({ lastProject: 'beta' });
    rename.mockRestore();
  } finally {
    server.dispose();
    await fs.rm(ws, { recursive: true, force: true });
  }
});
