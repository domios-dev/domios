import { afterEach, expect, it, vi } from 'vitest';
import { createEventBus, createSseResponse } from './events';

afterEach(() => vi.useRealTimers());
it('streams project events without an idle heartbeat and releases the subscription', async () => {
  vi.useFakeTimers();
  const bus = createEventBus();
  const response = createSseResponse(bus, 'scratch', 0);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('connected');
  expect(vi.getTimerCount()).toBe(0);
  bus.emit({ type: 'render_started', project: 'scratch', revision: 1 });
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: render_started');
  await reader.cancel();
  expect(vi.getTimerCount()).toBe(0);
});
