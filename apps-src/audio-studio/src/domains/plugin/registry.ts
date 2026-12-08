import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import index from './registry.json';
import { template } from './dev';
import { descriptorSchema, installPlugin, pinDescriptor, readPlugin } from './store';

export function searchRegistry(query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return index.filter((entry) => terms.every((term) => `${entry.name} ${entry.description} ${entry.kind}`.toLowerCase().includes(term)));
}
export function curatedPluginDescriptor(name: string) {
  const entry = index.find((item) => item.name === name);
  if (!entry || entry.url !== `builtin:${entry.name}` || (entry.kind !== 'instrument' && entry.kind !== 'effect')) throw new Error('Unknown curated plugin.');
  const source = template(entry.kind, entry.name);
  const sha256 = createHash('sha256').update(source).digest('hex');
  if (sha256 !== entry.sha256 || entry.license !== 'MIT') throw new Error('Curated plugin failed source or license verification.');
  const descriptor = { id: entry.name, version: entry.version, name: entry.name, kind: entry.kind, format: 'wam2-single-processor', processor: 'processor.js', processorName: entry.name, parameters: [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5 }], state: { gain: 0.5 }, license: entry.license, componentLicenses: { 'processor.js': [entry.license] }, files: { 'processor.js': sha256 } };
  return { descriptor, source };
}
export async function installCurated(workspace: string, name: string) {
  const { descriptor, source } = curatedPluginDescriptor(name);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-registry-'));
  try {
    await fs.writeFile(path.join(dir, 'processor.js'), source);
    await fs.writeFile(path.join(dir, 'descriptor.json'), JSON.stringify(descriptor));
    try { return await installPlugin(workspace, path.join(dir, 'descriptor.json')); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      const existing = await readPlugin(workspace, descriptor.id, descriptor.version).catch(() => { throw error; });
      if (existing.pin.sha256 !== pinDescriptor({ ...descriptorSchema.parse(descriptor), determinism: existing.descriptor.determinism }).sha256) throw new Error('Installed registry version does not match the reviewed artifact.');
      return existing;
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
