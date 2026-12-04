import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPluginProject, createPluginProject } from './dev';
import { renderPluginLane } from './offline';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('local plugin projects', () => {
  it('creates an instrument, builds immutable versions and renders its MIDI', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-dev-'));
    const project = await createPluginProject(dir, 'bass', 'instrument');
    const first = await buildPluginProject(dir, 'bass');
    const source = await fs.readFile(path.join(project.path, 'processor.js'));
    const out = await renderPluginLane({ descriptor: first.descriptor, resources: { 'processor.js': source }, sampleRate: 48000, input: [new Float32Array(256), new Float32Array(256)], events: [{ frame: 0, type: 'wam-midi', data: { bytes: [144, 48, 100] } }], state: first.descriptor.state });
    expect(out[0].some((value) => value !== 0)).toBe(true);
    expect((await buildPluginProject(dir, 'bass')).pin).toEqual(first.pin);
    await fs.appendFile(path.join(project.path, 'processor.js'), '\n// edited\n');
    const second = await buildPluginProject(dir, 'bass');
    expect(second.pin.version).not.toBe(first.pin.version);
    expect(await fs.readFile(path.join(dir, 'plugins', 'bass', first.pin.version, 'processor.js'))).toEqual(source);
  });
  it('refuses traversal and disallowed licenses', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-dev-'));
    await expect(createPluginProject(dir, '..', 'effect')).rejects.toThrow();
    const project = await createPluginProject(dir, 'drive', 'effect');
    const file = path.join(project.path, 'plugin.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8')); manifest.license = 'LGPL-2.1';
    await fs.writeFile(file, JSON.stringify(manifest));
    await expect(buildPluginProject(dir, 'drive')).rejects.toThrow();
  });
});
