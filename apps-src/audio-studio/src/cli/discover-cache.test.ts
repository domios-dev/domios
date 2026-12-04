import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { discoverBackend } from './discover.mjs';

it('reuses a scoped healthy instance and rediscovers when its identity changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aus-discovery-'));
  try {
    const env = { LOCALAPPDATA: dir, HOME: dir, XDG_DATA_HOME: dir, CODETERM_TAB_ID: 'tab-a', CODETERM_API_URL: 'local' };
    let listed = 0;
    let identity = 'instance-a';
    const options = { listApps: async () => { listed++; return [{ slug: 'audio-studio', app_id: 'app-a', backend_runtime: { port: 43210 } }]; }, probeHealth: async () => ({ ok: true, instanceId: identity }) };
    const first = await discoverBackend(env, options);
    const second = await discoverBackend(env, options);
    expect(second.baseUrl).toBe(first.baseUrl);
    expect(JSON.stringify(second.health)).toBe(JSON.stringify(first.health));
    expect(listed).toBe(1);
    identity = 'instance-b';
    await discoverBackend(env, options);
    expect(listed).toBe(2);
    await discoverBackend({ ...env, CODETERM_TAB_ID: 'tab-b' }, options);
    expect(listed).toBe(3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
