import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installCurated, searchRegistry } from './registry';
import { renderPluginLane } from './offline';
import { template } from './dev';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('reviewed registry', () => {
  it('finds and installs source-pinned entries and processes audio', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-registry-test-'));
    expect(searchRegistry('saturator').map((x) => x.name)).toEqual(['studio-saturator']);
    const result = await installCurated(dir, 'studio-saturator');
    expect((await installCurated(dir, 'studio-saturator')).pin).toEqual(result.pin);
    const input = new Float32Array(128).fill(0.1);
    const output = await renderPluginLane({ descriptor: result.descriptor, resources: { 'processor.js': new TextEncoder().encode(template('effect', 'studio-saturator')) }, state: result.descriptor.state, input: [input, input], events: [], sampleRate: 48000 });
    expect(output[0][0]).toBeGreaterThan(0.1);
    await expect(installCurated(dir, 'missing')).rejects.toThrow(/Unknown/);
  });
});
