import vm from 'node:vm';
import { expect, it } from 'vitest';
import { createPluginContext } from './plugin-context.mjs';

it('runs DSP global lookups close to native speed', () => {
  const context = createPluginContext({ AudioWorkletProcessor: class {}, webAudioModules: {}, registerProcessor() {}, sampleRate: 48000, getFrame: () => 128 });
  const script = new vm.Script(`(function dsp(n) {
    let low = 0, band = 0;
    const values = new Float64Array(128);
    for (let i = 0; i < n; i++) {
      const input = Math.sin(i * 0.01);
      low += 0.08 * band;
      band += 0.08 * (input - low - 0.7 * band);
      values[i & 127] = low;
    }
    return values[127];
  })`);
  const native = script.runInThisContext();
  const plugin = script.runInContext(context);
  const count = 2_000_000;
  native(count); plugin(count);
  const measure = (fn: (count: number) => number) => {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const result = fn(count);
      times.push(performance.now() - start);
      expect(Number.isFinite(result)).toBe(true);
    }
    return times.sort((a, b) => a - b)[1];
  };
  const nativeMs = measure(native), pluginMs = measure(plugin);
  expect(plugin(count)).toBe(native(count));
  expect(pluginMs).toBeLessThan(nativeMs * 3 + 10);
});
