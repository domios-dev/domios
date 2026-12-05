import { expect, it } from 'vitest';
import type { ProjectDoc } from '../../../shared/contract';
import { createTestSineVoiceFactory, renderVoicesForSchedule, renderVoicesForScheduleAsync } from './mix';
import type { RenderSchedule } from './schedule';

it('keeps cooperative voice buffers byte-identical to synchronous output, including tails', async () => {
  const schedule: RenderSchedule = {
    sampleRate: 8000, bpm: 120, beatsPerBar: 4, fromBeat: 0, toBeat: 1,
    rangeFrames: 4000, blockSize: 128, maxTailFrames: 800, lanes: [], samples: [],
    notes: [
      { laneId: 'a', clipId: 'c', instrumentId: 'i', noteId: 'n1', pitch: 60, velocity: 0.8, seed: 1, startFrame: 0, endFrame: 3990, clipGainDb: -3 },
      { laneId: 'b', clipId: 'c', instrumentId: 'i', noteId: 'n2', pitch: 67, velocity: 0.7, seed: 2, startFrame: 100, endFrame: 2000, clipGainDb: 0 },
    ],
  };
  const doc = { instruments: [{ id: 'i', engine: 'test', params: {} }] } as ProjectDoc;
  const factory = createTestSineVoiceFactory();
  const reference = renderVoicesForSchedule(schedule, doc, factory, () => undefined);
  const actual = await renderVoicesForScheduleAsync(schedule, doc, factory, () => undefined);
  expect(actual.totalFrames).toBe(reference.totalFrames);
  for (const id of ['a', 'b']) for (const side of ['left', 'right'] as const) {
    const a = actual.laneVoiceBuffers[id][side], b = reference.laneVoiceBuffers[id][side];
    expect(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).toEqual(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  }
});

it('stops cooperative voice generation after supersession', async () => {
  const schedule: RenderSchedule = {
    sampleRate: 8000, bpm: 120, beatsPerBar: 4, fromBeat: 0, toBeat: 200,
    rangeFrames: 800000, blockSize: 128, maxTailFrames: 800, lanes: [], samples: [],
    notes: [{ laneId: 'a', clipId: 'c', instrumentId: 'i', noteId: 'n', pitch: 60, velocity: 0.8, seed: 1, startFrame: 0, endFrame: 800000, clipGainDb: 0 }],
  };
  const doc = { instruments: [{ id: 'i', engine: 'test', params: {} }] } as ProjectDoc;
  const controller = new AbortController();
  const render = renderVoicesForScheduleAsync(schedule, doc, createTestSineVoiceFactory(), () => undefined, 1, controller.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  const start = performance.now();
  controller.abort(new Error('superseded'));
  await expect(render).rejects.toThrow('superseded');
  expect(performance.now() - start).toBeLessThan(200);
});
