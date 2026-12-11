import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installCurated } from './registry';
import { probePlugin } from './probe';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
describe('plugin probe', () => {
  it('renders a test note and writes waveform and spectrogram with analysis', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-plugin-probe-'));
    await installCurated(dir, 'studio-sine');
    const result = await probePlugin(dir, 'studio-sine', { note: 'C2', duration: 0.2, params: { gain: 0.4 } });
    expect((await fs.readFile(result.waveform)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect((await fs.readFile(result.spectrogram)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(result.peakDbfs).toBeGreaterThan(-20);
    expect(result.crestDb).toBeGreaterThan(0);
    expect(result.bands.length).toBeGreaterThan(0);
    expect(result.aliasingEstimate.method).toBe('2x-oversampled-reference-residual-proxy');
    expect(result.aliasingEstimate.ratio).toBeGreaterThanOrEqual(0);
    expect(result.aliasingEstimate.ratio).toBeLessThan(0.1);
    await expect(probePlugin(dir, 'studio-sine', { params: { gain: 10 } })).rejects.toThrow(/Invalid plugin parameter/);
  });
});
