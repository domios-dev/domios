import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderPluginLane } from './offline';
import type { PluginDescriptor } from './store';

let dir = '';
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });
it('documents Node permission restrictions and the remaining network access', async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-permission-test-'));
  const outside = path.join(dir, 'outside.txt'); await fs.writeFile(outside, 'private');
  const output = path.join(dir, 'write.txt');
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing test port');
  let connected!: () => void;
  const connection = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1000);
    connected = () => { clearTimeout(timer); resolve(true); };
  });
  server.once('connection', () => connected());
  const source = `const p = AudioWorkletProcessor.constructor('return process')();
const fs = p.getBuiltinModule('fs'), child = p.getBuiltinModule('child_process'), net = p.getBuiltinModule('net');
let readDenied = false, writeDenied = false, spawnDenied = false;
try { fs.readFileSync(${JSON.stringify(outside)}); } catch { readDenied = true; }
try { fs.writeFileSync(${JSON.stringify(output)}, 'x'); } catch { writeDenied = true; }
try { child.spawnSync(p.execPath, ['-e', '']); } catch { spawnDenied = true; }
const socket = net.connect(${address.port}, '127.0.0.1'); socket.on('error', () => {}); socket.on('connect', () => socket.end());
class P extends AudioWorkletProcessor {
  constructor(o) { super(); Object.assign(this,o.processorOptions); webAudioModules.addWam(this); this.port.onmessage = ({data}) => this.port.postMessage({id:data.id,response:data.request}); }
  scheduleEvents() {}
  process(_inputs, outputs) { outputs[0][0][0]=+readDenied; outputs[0][0][1]=+writeDenied; outputs[0][0][2]=+spawnDenied; return true; }
}
registerProcessor('permissions',P);`;
  const sha = createHash('sha256').update(source).digest('hex');
  const descriptor: PluginDescriptor = { id: 'permissions', version: '1', name: 'Permissions', kind: 'effect', format: 'wam2-single-processor', processor: 'processor.js', processorName: 'permissions', parameters: [], state: {}, license: 'MIT', componentLicenses: { 'processor.js': ['MIT'] }, files: { 'processor.js': sha } };
  try {
    const audio = await renderPluginLane({ descriptor, resources: { 'processor.js': new TextEncoder().encode(source) }, sampleRate: 48000, input: [new Float32Array(128), new Float32Array(128)], events: [], state: {} });
    expect(Array.from(audio[0].subarray(0, 3))).toEqual([1, 1, 1]);
    const networkAllowed = await connection;
    if (Number(process.versions.node.split('.')[0]) === 22) expect(networkAllowed).toBe(true); // Node 22 does not restrict networking.
    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
