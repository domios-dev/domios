import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UiApi } from '../../shared/contract';
import { createBrowserWam } from './browser';

const messages: any[] = [];
let processorOptions: any;
class FakeNode {
  constructor(_context: unknown, _name: string, options: any) { processorOptions = options.processorOptions; }
  port = { onmessage: null as null | ((event: { data: unknown }) => void), postMessage: (message: any) => {
    messages.push(message);
    if (message.request && message.request !== 'add/event') queueMicrotask(() => this.port.onmessage?.({ data: { id: message.id, response: message.request } }));
  }, close: () => {} };
  disconnect() {}
}
afterEach(() => { vi.unstubAllGlobals(); messages.length = 0; });
describe('browser WAM host', () => {
  it('loads pinned source, restores state, and sends WAM events', async () => {
    vi.stubGlobal('AudioWorkletNode', FakeNode);
    const pin = { id: 'sine', version: '1', sha256: 'a'.repeat(64) };
    const descriptor = { id: 'sine', version: '1', kind: 'instrument', processor: 'processor.js', processorName: 'sine', parameters: [], state: { gain: 0.3 }, files: { 'processor.js': 'b'.repeat(64) } };
    const api = { get: vi.fn().mockResolvedValue({ plugins: [{ pin, descriptor }] }), url: (value: string) => `/api/${value}` } as unknown as UiApi;
    const addModule = vi.fn().mockResolvedValue(undefined);
    const context = { audioWorklet: { addModule } } as unknown as AudioContext;
    const host = await createBrowserWam(context, api, pin);
    expect(addModule).toHaveBeenCalledTimes(2);
    expect(messages.map((message) => message.request)).toEqual(['initialize/processor', 'set/state']);
    expect(messages[1].content.state).toEqual({ gain: 0.3 });
    expect(Number.isInteger(processorOptions.seed)).toBe(true);
    host.schedule({ type: 'wam-midi', time: 1.25, data: { bytes: [144, 48, 100] } });
    expect(messages[2].content.event).toMatchObject({ type: 'wam-midi', time: 1.25 });
    host.destroy();
  });
});
