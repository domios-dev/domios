import { createHash } from 'node:crypto';
import { template } from './dev';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installPlugin, listPlugins, readPlugin, removePlugin } from './store';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }))); });
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-')); dirs.push(dir);
  const source = path.join(dir, 'source'); await fs.mkdir(source);
  const bytes = template('effect', 'test');
  await fs.writeFile(path.join(source, 'processor.js'), bytes);
  const descriptor = { id: 'test', version: '1.0.0', name: 'Test', kind: 'effect', format: 'wam2-single-processor', processor: 'processor.js', processorName: 'test', parameters: [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5 }], state: {}, license: 'MIT', componentLicenses: { 'processor.js': ['MIT'] }, files: { 'processor.js': createHash('sha256').update(bytes).digest('hex') } };
  const file = path.join(source, 'plugin.json');
  const write = async (value: unknown) => fs.writeFile(file, JSON.stringify(value));
  await write(descriptor);
  return { dir, source, file, descriptor, write };
}
describe('plugin store', () => {
  it('installs, lists, verifies and removes an immutable pinned version', async () => {
    const f = await fixture();
    await f.write({ ...f.descriptor, tailSec: 3.5 });
    const installed = await installPlugin(f.dir, f.file);
    expect(installed.descriptor.tailSec).toBe(3.5);
    expect(installed.pin.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await listPlugins(f.dir)).toEqual([installed]);
    expect((await readPlugin(f.dir, 'test', '1.0.0')).pin).toEqual(installed.pin);
    await expect(installPlugin(f.dir, f.file)).rejects.toThrow();
    await removePlugin(f.dir, 'test', '1.0.0');
    expect(await listPlugins(f.dir)).toEqual([]);
  });
  it('refuses unsupported licenses, module formats, traversal and corrupt resources', async () => {
    const f = await fixture();
    for (const change of [{ license: 'LGPL-2.1' }, { license: 'unknown' }, { format: 'arbitrary-graph' }, { id: '..' }, { processor: '../escape' }]) {
      await f.write({ ...f.descriptor, ...change });
      await expect(installPlugin(f.dir, f.file)).rejects.toThrow(/refused/i);
    }
    await f.write(f.descriptor);
    await fs.writeFile(path.join(f.source, 'processor.js'), 'tampered');
    await expect(installPlugin(f.dir, f.file)).rejects.toThrow(/SHA-256/);
    expect(await listPlugins(f.dir)).toEqual([]);
  });
  it('refuses undeclared or disallowed embedded licenses even with an MIT package declaration', async () => {
    const f = await fixture();
    for (const notice of ['// SPDX-License-Identifier: MPL-2.0', '// SPDX-License-Identifier: LGPL-2.1-only', '// SPDX-License-Identifier: MIT OR GPL-3.0', '// Mozilla Public License Version 2.0']) {
      await fs.writeFile(path.join(f.source, 'processor.js'), notice);
      await f.write({ ...f.descriptor, files: { 'processor.js': createHash('sha256').update(notice).digest('hex') } });
      await expect(installPlugin(f.dir, f.file)).rejects.toThrow(/license/i);
    }
  });
  it('marks a processor nondeterministic when fresh runs disagree', async () => {
    const f = await fixture();
    const source = `const pid = globalThis.constructor.constructor('return process')().pid;
class P extends AudioWorkletProcessor {
  constructor(o) { super(); Object.assign(this,o.processorOptions); webAudioModules.addWam(this); this.port.onmessage=({data})=>this.port.postMessage({id:data.id,response:data.request}); }
  scheduleEvents() {} process(_in,out) { out[0][0][0]=pid; return true; }
} registerProcessor('test', P);`;
    await fs.writeFile(path.join(f.source, 'processor.js'), source);
    await f.write({ ...f.descriptor, files: { 'processor.js': createHash('sha256').update(source).digest('hex') } });
    expect((await installPlugin(f.dir, f.file)).descriptor.determinism).toBe('nondeterministic');
  });
  it('detects changes to installed resources', async () => {
    const f = await fixture(); await installPlugin(f.dir, f.file);
    await fs.writeFile(path.join(f.dir, 'plugins', 'test', '1.0.0', 'processor.js'), 'tampered');
    await expect(readPlugin(f.dir, 'test', '1.0.0')).rejects.toThrow(/SHA-256/);
  });
});
