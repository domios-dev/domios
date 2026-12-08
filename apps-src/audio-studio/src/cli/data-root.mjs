import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOST_DATA_ENV = 'DOMIOS_APP_DATA_DIR';
export const MIGRATION_MARKER = '.aus-data-root.json';

export function legacyDataRoot(env = process.env, platform = process.platform) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'win32') return path.resolve(env.LOCALAPPDATA?.trim() || env.APPDATA?.trim() || path.join(home, 'AppData', 'Local'), 'audio-studio');
  if (platform === 'darwin') return path.resolve(home, 'Library', 'Application Support', 'audio-studio');
  return path.resolve(env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share'), 'audio-studio');
}

export function resolveDataRoot(env = process.env, platform = process.platform) {
  const legacy = legacyDataRoot(env, platform);
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(legacy, MIGRATION_MARKER), 'utf8'));
    if (marker.version !== 1 || typeof marker.dataRoot !== 'string' || !path.isAbsolute(marker.dataRoot)) throw new Error('invalid marker');
    const hostRoot = env[HOST_DATA_ENV]?.trim();
    if (hostRoot && path.resolve(marker.dataRoot) !== path.resolve(hostRoot, 'migrated-data')) throw new Error('marker does not match host data root');
    return path.resolve(marker.dataRoot);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`Cannot resolve Audio Studio data root: ${error.message}`);
  }
  // Existing data stays authoritative until the verified migration publishes the marker.
  try {
    if (fs.readdirSync(legacy).some((name) => name !== 'discovery' && !name.startsWith(`${MIGRATION_MARKER}.`))) return legacy;
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const hostRoot = env[HOST_DATA_ENV]?.trim();
  return hostRoot ? path.resolve(hostRoot, 'migrated-data') : legacy;
}
