import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Script } from 'node:vm';
import { descriptorSchema, installPlugin, pinDescriptor, readPlugin } from './store';

const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;
function devDir(workspace: string, name: string) {
  if (!validName.test(name) || name === '.' || name === '..') throw new Error('Plugin name must be an identifier.');
  return path.join(workspace, 'plugins-dev', name);
}
export function template(kind: 'instrument' | 'effect', processorName: string) {
  return `// SPDX-License-Identifier: MIT
// Edit this DSP processor, then run aus plugin build.
class StudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(); Object.assign(this, options.processorOptions);
    this.events = []; this.gain = 0.5; this.phase = 0; this.frequency = 440; this.active = false;
    webAudioModules.addWam(this);
    this.port.onmessage = ({ data }) => {
      if (data.destroy) { this.destroy(); return; }
      if (data.request === 'set/state') this.gain = data.content.state.gain ?? 0.5;
      if (data.request === 'add/event') this.scheduleEvents(data.content.event);
      if (data.request) this.port.postMessage({ id: data.id, response: data.request });
    };
  }
  scheduleEvents(...events) { this.events.push(...events); this.events.sort((a, b) => a.time - b.time); }
  clearEvents() { this.events = []; }
  emitEvents(...events) { webAudioModules.emitEvents(this, ...events); }
  getCompensationDelay() { return 0; }
  destroy() { webAudioModules.removeWam(this); this.port.close(); }
  process(inputs, outputs) {
    for (let i = 0; i < outputs[0][0].length; i++) {
      while (this.events.length && Math.round(this.events[0].time * sampleRate) <= currentFrame + i) {
        const event = this.events.shift();
        if (event.type === 'wam-automation' && event.data.id === 'gain') this.gain = event.data.value;
        if (event.type === 'wam-midi') {
          const [status, note, velocity] = event.data.bytes;
          if ((status & 240) === 144 && velocity) { this.frequency = 440 * 2 ** ((note - 69) / 12); this.active = true; }
          if ((status & 240) === 128 || ((status & 240) === 144 && !velocity)) this.active = false;
        }
      }
      for (let channel = 0; channel < outputs[0].length; channel++) {
        const input = inputs[0]?.[channel]?.[i] ?? 0;
        outputs[0][channel][i] = ${kind === 'instrument' ? 'this.active ? Math.sin(this.phase) * this.gain : 0' : 'Math.tanh(input * (1 + this.gain * 8))'};
      }
      this.phase = (this.phase + 2 * Math.PI * this.frequency / sampleRate) % (2 * Math.PI);
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(processorName)}, StudioProcessor);
`;
}
export async function createPluginProject(workspace: string, name: string, kind: 'instrument' | 'effect') {
  const dir = devDir(workspace, name);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'processor.js'), template(kind, name), { flag: 'wx' });
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ id: name, name, kind, processorName: name, license: 'MIT', parameters: [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5 }], state: { gain: 0.5 } }, null, 2) + '\n', { flag: 'wx' });
  return { path: dir };
}
export async function buildPluginProject(workspace: string, name: string, sourceDir?: string) {
  const dir = sourceDir ?? devDir(workspace, name);
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8'));
  if (manifest.id !== name) throw new Error('Plugin id must match its development directory.');
  const processor = await fs.readFile(path.join(dir, 'processor.js'));
  new Script(processor.toString('utf8'), { filename: 'processor.js' });
  const sha = createHash('sha256').update(processor).digest('hex');
  const versionHash = createHash('sha256').update(JSON.stringify(manifest)).update(processor).digest('hex');
  const descriptor = descriptorSchema.parse({ ...manifest, version: `0.0.0-${versionHash.slice(0, 16)}`, format: 'wam2-single-processor', processor: 'processor.js', processorName: manifest.processorName, componentLicenses: { 'processor.js': [manifest.license] }, files: { 'processor.js': sha } });
  const file = path.join(dir, 'descriptor.json');
  await fs.writeFile(file, JSON.stringify(descriptor, null, 2) + '\n');
  try { return await installPlugin(workspace, file); }
  catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    const existing = await readPlugin(workspace, name, descriptor.version).catch(() => { throw error; });
    if (existing.pin.sha256 !== pinDescriptor({ ...descriptor, determinism: existing.descriptor.determinism }).sha256) throw new Error('Plugin version already exists with different metadata.');
    return existing;
  }
}
