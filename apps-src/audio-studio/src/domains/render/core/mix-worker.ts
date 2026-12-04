import { parentPort, workerData } from 'node:worker_threads';
import { defaultMixFxFns, mixRenderedLanes, type MixKernelInput } from './mix';
import { measureLoudness } from './loudness';
import { encodeWav } from './wav';

if (!parentPort) throw new Error('Mix worker requires a parent port');
try {
  const result = mixRenderedLanes(workerData as MixKernelInput, encodeWav, measureLoudness, defaultMixFxFns,
    workerData.reportProgress ? (progress) => parentPort!.postMessage({ progress }) : undefined);
  const transfers = new Set<ArrayBuffer>();
  for (const bytes of [result.mix, ...result.stems.map((stem) => stem.wav)]) {
    if (bytes.buffer instanceof ArrayBuffer) transfers.add(bytes.buffer);
  }
  parentPort.postMessage({ ok: true, result }, [...transfers]);
} catch (err) {
  parentPort.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
}
