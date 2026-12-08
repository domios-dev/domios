// Single-use process: Node permissions are defense in depth, not a sandbox for hostile code.
import vm from 'node:vm';
import { createByteReader, writeBytes } from './byte-reader.mjs';
import { createWamEnvironment } from './wam-env.mjs';
import { createPluginContext } from './plugin-context.mjs';

// Read exactly the requested bytes without retaining the rest of the song.
const { readBytes } = createByteReader(process.stdin, 'Unexpected end of plugin input.');
const headerLength = (await readBytes(4)).readUInt32LE();
const request = JSON.parse((await readBytes(headerLength)).toString());
const { descriptor, source, sampleRate, frames, events, state } = request;
const wasm = {};
for (const resource of request.wasm) wasm[resource.name] = await WebAssembly.compile(await readBytes(resource.length));
if (!Number.isSafeInteger(frames) || frames < 0) throw new Error('Invalid plugin frame count.');
let frame = 0;
let registered;
const groupId = 'audio-studio', groupKey = 'audio-studio';
const { environment: webAudioModules, group } = createWamEnvironment(groupId, groupKey);
let response;
class AudioWorkletProcessor {
  constructor() { this.port = { onmessage: null, postMessage: (value) => { response = value; }, close() {} }; }
}
const context = createPluginContext({ AudioWorkletProcessor, webAudioModules, sampleRate, getFrame: () => frame,
  registerProcessor(name, ctor) { if (registered || name !== descriptor.processorName) throw Error('Unexpected processor registration.'); registered = ctor; },
});
// A render-local clock and PRNG remove common ambient entropy sources.
context.__seed = request.seed >>> 0;
new vm.Script(`
  (() => {
    let x = __seed || 1;
    const next = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; };
    Math.random = () => next() / 4294967296;
    const NativeDate = Date;
    function RenderDate(...args) {
      if (!new.target) return new NativeDate(Math.floor(currentTime * 1000)).toString();
      return Reflect.construct(NativeDate, args.length ? args : [Math.floor(currentTime * 1000)], new.target);
    }
    Object.setPrototypeOf(RenderDate, NativeDate);
    RenderDate.prototype = NativeDate.prototype;
    RenderDate.now = () => Math.floor(currentTime * 1000);
    globalThis.Date = RenderDate;
    globalThis.performance = { now: () => currentTime * 1000 };
    globalThis.crypto = { getRandomValues(array) {
      if (!ArrayBuffer.isView(array) || array instanceof DataView || array instanceof Float32Array || array instanceof Float64Array || array.byteLength > 65536) throw new TypeError('Expected an integer typed array of at most 65536 bytes.');
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 255;
      return array;
    } };
  })();
`).runInContext(context, { timeout: 1000 });
new vm.Script(source, { filename: descriptor.processor }).runInContext(context, { timeout: 1000 });
if (!registered) throw Error('Processor was not registered.');
const processor = new registered({ processorOptions: { groupId, moduleId: descriptor.id, instanceId: 'instance-1', useSab: false, wasm, seed: request.seed } });
if (group.member('instance-1') !== processor || typeof processor.scheduleEvents !== 'function' || typeof processor.process !== 'function') throw Error('Processor does not implement the WAM contract.');
async function call(requestName, content) {
  if (typeof processor.port.onmessage !== 'function') throw Error('WAM processor lacks the request port.');
  response = undefined;
  await processor.port.onmessage({ data: { id: 1, request: requestName, content } });
  if (!response || response.id !== 1 || response.content === 'error') throw Error(`WAM ${requestName} failed.`);
}
await call('initialize/processor', {});
await call('set/state', { state });
const automation = request.automation.map((id) => ({ id, previous: undefined }));
let eventIndex = 0;
const chunkFrames = 32768; // multiple of the Web Audio 128-frame quantum
for (let start = 0; start < frames; start += chunkFrames) {
  const count = Math.min(chunkFrames, frames - start);
  const input = [];
  for (let c = 0; c < 2; c++) {
    const bytes = await readBytes(count * 4);
    input.push(new Float32Array(bytes.buffer, bytes.byteOffset, count));
  }
  for (const curve of automation) {
    const bytes = await readBytes(count * 8);
    curve.values = new Float64Array(bytes.buffer, bytes.byteOffset, count);
  }
  const output = [new Float32Array(count), new Float32Array(count)];
  for (frame = start; frame < start + count; frame += 128) {
    const end = Math.min(frame + 128, frames);
    const local = frame - start;
    const block = [new Float32Array(128), new Float32Array(128)];
    for (let c = 0; c < 2; c++) block[c].set(input[c].subarray(local, local + end - frame));
    const dest = [new Float32Array(128), new Float32Array(128)];
    const ready = [];
    while (eventIndex < events.length && events[eventIndex].frame < frame + 128) {
      const event = events[eventIndex++];
      ready.push({ type: event.type, time: event.frame / sampleRate, data: event.data });
    }
    for (const curve of automation) for (let i = frame; i < end; i++) {
      const value = curve.values[i - start];
      if (value !== curve.previous) ready.push({ type: 'wam-automation', time: i / sampleRate, data: { id: curve.id, value, normalized: false } });
      curve.previous = value;
    }
    ready.sort((a, b) => a.time - b.time);
    processor.scheduleEvents(...ready);
    processor.process([block], [dest], {});
    for (let c = 0; c < 2; c++) output[c].set(dest[c].subarray(0, end - frame), local);
  }
  for (const channel of output) await writeBytes(process.stdout, Buffer.from(channel.buffer));
}

// Boundary events carry note-offs even when the descriptor requests no tail.
if (eventIndex < events.length) {
  const boundary = events.slice(eventIndex).map((event) => ({ type: event.type, time: event.frame / sampleRate, data: event.data }));
  processor.scheduleEvents(...boundary);
}

const stats = Buffer.alloc(8);
stats.writeDoubleLE(process.resourceUsage().maxRSS);
await new Promise((resolve, reject) => process.stdout.write(stats, (error) => error ? reject(error) : resolve()));
// Release the stdin handle so this single-use child exits once the stats are written.
process.stdin.destroy();
