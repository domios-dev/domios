import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createByteReader, writeBytes } from './byte-reader.mjs';
import type { PluginDescriptor } from './store';

export type WamEvent = { frame: number; type: 'wam-midi' | 'wam-automation'; data: unknown };
export interface LanePluginInput { descriptor: PluginDescriptor; resources: Record<string, Uint8Array>; sampleRate: number; input: [Float32Array, Float32Array]; events: WamEvent[]; seed?: string; automation?: Array<{ id: string; values: Float64Array }>; state: unknown; onPeakRss?: (kib: number) => void }
/** Render one lane in a separate process. Node permissions are defense in depth, not isolation from hostile code. */
export async function renderPluginLane(input: LanePluginInput, timeoutMs = 30_000, signal?: AbortSignal): Promise<[Float32Array, Float32Array]> {
  signal?.throwIfAborted();
  const frames = input.input[0].length;
  if (input.input[1].length !== frames || !Number.isInteger(input.sampleRate) || input.sampleRate < 8000 || input.sampleRate > 384000) throw new Error('Invalid plugin lane input.');
  if (input.events.some((event, i) => !Number.isInteger(event.frame) || event.frame < 0 || event.frame > frames || (i > 0 && event.frame < input.events[i - 1].frame))) throw new Error('Plugin events must be ordered within the rendered lane.');
  for (const [name, expected] of Object.entries(input.descriptor.files)) {
    const bytes = input.resources[name];
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error(`Plugin resource ${name} failed SHA-256 verification.`);
  }
  const source = new TextDecoder().decode(input.resources[input.descriptor.processor]);
  const wasm = Object.entries(input.resources).filter(([name]) => name.endsWith('.wasm'));
  if (input.automation?.some((curve) => curve.values.length !== frames)) throw new Error('Invalid plugin automation length.');
  const runner = fileURLToPath(new URL('./offline-child.mjs', import.meta.url));
  const environment = fileURLToPath(new URL('./wam-env.mjs', import.meta.url));
  const contextFactory = fileURLToPath(new URL('./plugin-context.mjs', import.meta.url));
  const byteReader = fileURLToPath(new URL('./byte-reader.mjs', import.meta.url));
  const seed = createHash('sha256').update(input.seed ?? (input.descriptor.id + '@' + input.descriptor.version)).digest().readUInt32LE(0);
  const header = Buffer.from(JSON.stringify({ seed, descriptor: input.descriptor, source, wasm: wasm.map(([name, bytes]) => ({ name, length: bytes.byteLength })), sampleRate: input.sampleRate, frames, state: input.state, events: input.events, automation: input.automation?.map((curve) => curve.id) ?? [] }));
  const prefix = Buffer.alloc(4); prefix.writeUInt32LE(header.length);
  const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${runner}`, `--allow-fs-read=${environment}`, `--allow-fs-read=${contextFactory}`, `--allow-fs-read=${byteReader}`, runner], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const errors: Buffer[] = [];
  child.stderr.on('data', (data: Buffer) => errors.push(data));
  child.stdin.on('error', () => {});
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetTimer = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs); };
  resetTimer();
  const abort = () => child.kill();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    let error: Error | undefined;
    child.on('error', (err) => { error = err; });
    child.on('close', (code) => resolve({ code, error }));
  });
  const { readInto: readBytes } = createByteReader(child.stdout, 'Unexpected end of plugin output.', resetTimer);
  const write = (data: Uint8Array) => writeBytes(child.stdin, data);
  const output: [Float32Array, Float32Array] = [new Float32Array(frames), new Float32Array(frames)];
  let transportError: unknown;
  try {
    await write(prefix); await write(header);
    for (const [, bytes] of wasm) await write(bytes);
    for (let start = 0; start < frames; start += 32768) {
      const count = Math.min(32768, frames - start);
      // Drain stdout while feeding stdin: either OS pipe may fill before the other
      // side's final write callback fires, especially on Windows.
      await Promise.all([
        (async () => {
          for (const channel of input.input) await write(Buffer.from(channel.buffer, channel.byteOffset + start * 4, count * 4));
          for (const curve of input.automation ?? []) await write(Buffer.from(curve.values.buffer, curve.values.byteOffset + start * 8, count * 8));
        })(),
        (async () => { for (const channel of output) await readBytes(Buffer.from(channel.buffer, start * 4, count * 4)); })(),
      ]);
    }
    const stats = Buffer.alloc(8);
    await readBytes(stats);
    input.onPeakRss?.(stats.readDoubleLE());
    child.stdin.end();
  } catch (error) { transportError = error; child.stdin.destroy(); }
  const result = await closed;
  clearTimeout(timer); signal?.removeEventListener('abort', abort);
  if (signal?.aborted) throw signal.reason;
  if (result.error) throw result.error;
  if (result.code !== 0 || timedOut) throw new Error(`Plugin process ${timedOut ? 'timed out' : 'failed'}: ${Buffer.concat(errors).toString()}`);
  if (transportError) throw transportError;
  return output;
}
