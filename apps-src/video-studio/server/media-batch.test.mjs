import { describe, expect, it } from 'vitest';
import { mapWithConcurrency, resolveBatchConcurrency } from './media-batch.mjs';

describe('batch import concurrency', () => {
  it('keeps at most the limit in flight and returns results in input order', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 37 }, (_, i) => i);
    const results = await mapWithConcurrency(items, 4, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return item * 2;
    });
    expect(results).toEqual(items.map((i) => i * 2));
    expect(peak).toBe(4);
  });

  it('clamps requested concurrency to 1..8 with a default of 4', () => {
    expect(resolveBatchConcurrency(undefined)).toBe(4);
    expect(resolveBatchConcurrency(0)).toBe(4);
    expect(resolveBatchConcurrency(2)).toBe(2);
    expect(resolveBatchConcurrency(64)).toBe(8);
  });
});
