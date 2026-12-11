import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bundledLibraryDir } from '../../shared/bundled-library';
import { buildPluginProject } from './dev';

export async function installBundledPlugin(workspace: string, name: string) {
  if (!['dune-calc', 'essence-lab'].includes(name)) throw new Error('Unknown bundled plugin.');
  const sourceDir = path.join(bundledLibraryDir, 'plugins', name);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-bundled-plugin-'));
  try {
    await fs.copyFile(path.join(sourceDir, 'plugin.json'), path.join(dir, 'plugin.json'));
    await fs.copyFile(path.join(sourceDir, 'processor.js'), path.join(dir, 'processor.js'));
    return await buildPluginProject(workspace, name, dir);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
