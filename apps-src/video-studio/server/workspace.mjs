import path from 'node:path';

export function resolveWorkspaceDir(explicit, env, cwd) {
  return path.resolve(explicit || env.VIDEO_STUDIO_WORKSPACE_DIR || env.DOMIOS_APP_DATA_DIR || cwd);
}
