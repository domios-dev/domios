import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderPluginLane } from './offline';
import type { PluginDescriptor } from './store';

// A self-contained WAM processor using the WAM request/event contract.
const source = `class Gain extends AudioWorkletProcessor {
  constructor(options) {
    super(); Object.assign(this, options.processorOptions); this.events = []; this.gain = 1;
    webAudioModules.addWam(this);
    this.port.onmessage = ({data}) => {
      if (data.request === 'set/state') this.gain = data.content.state.gain;
      this.port.postMessage({id: data.id, response: data.request});
    };
  }
  scheduleEvents(...events) { this.events.push(...events); }
  process(inputs, outputs) {
    for (let i=0; i<128; i++) {
      while (this.events.length && Math.round(this.events[0].time * sampleRate) <= currentFrame + i) {
        const e = this.events.shift(); if (e.type === 'wam-automation') this.gain = e.data.value;
      }
      for (let c=0; c<2; c++) outputs[0][c][i] = inputs[0][c][i] * this.gain;
    }
    return true;
  }
}
registerProcessor('gain', Gain);`;
const bytes = (value: string) => new TextEncoder().encode(value);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const descriptor: PluginDescriptor = { id: 'gain', version: '1', name: 'Gain', kind: 'effect', format: 'wam2-single-processor', processor: 'processor.js', processorName: 'gain', parameters: [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5 }], state: {}, license: 'MIT', componentLicenses: { 'processor.js': ['MIT'] }, files: { 'processor.js': hash(source) } };
describe('offline WAM lane process', () => {
  it('applies state and frame-accurate events in 128-frame quanta deterministically', async () => {
    const request = { descriptor, resources: { 'processor.js': bytes(source) }, sampleRate: 48000, input: [new Float32Array(257).fill(1), new Float32Array(257).fill(0.5)] as [Float32Array, Float32Array], events: [{ frame: 130, type: 'wam-automation' as const, data: { id: 'gain', value: 0.25, normalized: false } }], state: { gain: 0.5 } };
    const first = await renderPluginLane(request);
    const second = await renderPluginLane(request);
    expect(first).toEqual(second);
    expect(first[0][129]).toBe(0.5); expect(first[0][130]).toBe(0.25); expect(first[1][256]).toBe(0.125);
  });
  it('renders 160 seconds of stereo automation deterministically against a chunked reference', async () => {
    const sampleRate = 48000, frames = 160 * sampleRate;
    const left = new Float32Array(frames).fill(0.75), right = new Float32Array(frames).fill(-0.5);
    const values = new Float64Array(frames);
    for (let point = 0; point < 300; point++) values.fill((point % 10 + 1) / 10, Math.floor(point * frames / 300), Math.floor((point + 1) * frames / 300));
    const request = { descriptor, resources: { 'processor.js': bytes(source) }, sampleRate, input: [left, right] as [Float32Array, Float32Array], events: [], automation: [{ id: 'gain', values }], state: { gain: 1 } };
    const rss: number[] = [];
    const first = await renderPluginLane({ ...request, onPeakRss: (value) => rss.push(value) });
    const second = await renderPluginLane({ ...request, onPeakRss: (value) => rss.push(value) });
    for (let start = 0; start < frames; start += sampleRate) {
      const end = Math.min(start + sampleRate, frames);
      expect(Buffer.from(first[0].buffer, start * 4, (end - start) * 4).equals(Buffer.from(second[0].buffer, start * 4, (end - start) * 4))).toBe(true);
      expect(Buffer.from(first[1].buffer, start * 4, (end - start) * 4).equals(Buffer.from(second[1].buffer, start * 4, (end - start) * 4))).toBe(true);
      for (let i = start; i < end; i++) {
        if (first[0][i] !== Math.fround(left[i] * values[i]) || first[1][i] !== Math.fround(right[i] * values[i])) throw new Error(`Reference mismatch at frame ${i}`);
      }
    }
    console.log(`Full-length peak RSS: host ${process.resourceUsage().maxRSS} KiB; children ${rss.join(", ")} KiB`);
    expect(rss).toHaveLength(2);
    for (const peak of rss) { expect(peak).toBeGreaterThan(0); expect(peak).toBeLessThan(256 * 1024); }
  }, 180000);
  it('delivers an end-boundary event when there are no tail samples', async () => {
    const code = source.replace('scheduleEvents(...events) { this.events.push(...events); }', "scheduleEvents(...events) { if (events.some(e => e.type === 'wam-midi')) throw Error('boundary delivered'); }");
    const request = { descriptor: { ...descriptor, files: { 'processor.js': hash(code) } }, resources: { 'processor.js': bytes(code) }, sampleRate: 48000, input: [new Float32Array(128), new Float32Array(128)] as [Float32Array, Float32Array], events: [{ frame: 128, type: 'wam-midi' as const, data: { bytes: [0x80, 48, 0] } }], state: { gain: 1 } };
    await expect(renderPluginLane(request)).rejects.toThrow('boundary delivered');
  });
  it('preserves the complete child error', async () => {
    const message = 'child-error-' + 'x'.repeat(12000) + '-end';
    const code = `throw new Error(${JSON.stringify(message)});`;
    await expect(renderPluginLane({ descriptor: { ...descriptor, files: { 'processor.js': hash(code) } }, resources: { 'processor.js': bytes(code) }, sampleRate: 48000, input: [new Float32Array(128), new Float32Array(128)], events: [], state: {} })).rejects.toThrow(message);
  });
  it('seeds random APIs and binds clocks to render time', async () => {
    const code = `class Entropy extends AudioWorkletProcessor {
      constructor(o) { super(); Object.assign(this,o.processorOptions); webAudioModules.addWam(this); this.port.onmessage=({data})=>this.port.postMessage({id:data.id,response:data.request}); }
      scheduleEvents() {}
      process(_in,out) { out[0][0][0]=Math.random(); out[0][0][1]=crypto.getRandomValues(new Uint8Array(1))[0]; out[0][0][2]=Date.now(); out[0][0][3]=new Date().getTime(); out[0][0][4]=performance.now(); return true; }
    } registerProcessor('gain', Entropy);`;
    const options = { descriptor: { ...descriptor, files: { 'processor.js': hash(code) } }, resources: { 'processor.js': bytes(code) }, sampleRate: 48000, input: [new Float32Array(256), new Float32Array(256)] as [Float32Array, Float32Array], events: [], state: {} };
    const first = await renderPluginLane({ ...options, seed: 'project:lane:plugin' });
    const second = await renderPluginLane({ ...options, seed: 'project:lane:plugin' });
    const other = await renderPluginLane({ ...options, seed: 'different' });
    expect(first).toEqual(second); expect(first[0][0]).not.toBe(other[0][0]);
    expect(first[0][2]).toBe(0); expect(first[0][130]).toBe(2); expect(first[0][131]).toBe(2); expect(first[0][132]).toBeCloseTo(128 / 48);
  });  it('terminates the child when a render is aborted', async () => {
    const source = 'while (true) {}';
    const controller = new AbortController();
    const promise = renderPluginLane({ descriptor: { ...descriptor, files: { 'processor.js': hash(source) } }, resources: { 'processor.js': bytes(source) }, sampleRate: 48000, input: [new Float32Array(128), new Float32Array(128)], events: [], state: {} }, 30000, controller.signal);
    controller.abort(new Error('superseded'));
    await expect(promise).rejects.toThrow('superseded');
  });  it('rejects a non-WAM processor and kills a non-terminating processor', async () => {
    const input = { descriptor, sampleRate: 48000, input: [new Float32Array(128), new Float32Array(128)] as [Float32Array, Float32Array], events: [], state: {} };
    const withSource = (value: string) => ({ ...input, descriptor: { ...descriptor, files: { 'processor.js': hash(value) } }, resources: { 'processor.js': bytes(value) } });
    await expect(renderPluginLane(withSource(`registerProcessor('gain', class extends AudioWorkletProcessor {});`))).rejects.toThrow(/WAM contract/);
    await expect(renderPluginLane(withSource('while (true) {}'), 250)).rejects.toThrow();
    await expect(renderPluginLane({ ...input, resources: { 'processor.js': bytes('corrupt') } })).rejects.toThrow(/SHA-256/);
  });
  it('completes 50 sequential multi-chunk spawns without pipe-wakeup stalls', async () => {
    const frames = 72_000;
    const input: [Float32Array, Float32Array] = [new Float32Array(frames).fill(0.25), new Float32Array(frames).fill(-0.25)];
    const req = { descriptor, resources: { 'processor.js': bytes(source) }, sampleRate: 48000, input, events: [], state: { gain: 0.5 } };
    for (let i = 0; i < 50; i++) {
      const out = await renderPluginLane(req, 5000);
      expect(out[0][frames - 1]).toBeCloseTo(0.125, 5);
    }
  }, 30_000);
});
