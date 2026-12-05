import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { resolveWorkspaceDir } from './workspace.mjs';

describe('studio workspace', () => {
  it('uses the host data directory while retaining explicit overrides', () => {
    const env = { DOMIOS_APP_DATA_DIR: '/host/studio' };
    expect(resolveWorkspaceDir(undefined, env, '/payload')).toBe(path.resolve('/host/studio'));
    expect(resolveWorkspaceDir('/custom', env, '/payload')).toBe(path.resolve('/custom'));
    expect(resolveWorkspaceDir(undefined, { ...env, VIDEO_STUDIO_WORKSPACE_DIR: '/env' }, '/payload')).toBe(path.resolve('/env'));
    expect(resolveWorkspaceDir(undefined, {}, '/payload')).toBe(path.resolve('/payload'));
  });
});
