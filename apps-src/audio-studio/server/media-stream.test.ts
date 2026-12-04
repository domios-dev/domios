import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { serveSilentWav, serveWavFile } from './media-stream';

describe('render media streaming', () => {
  it('serves exactly the requested bytes and metadata with range and validator semantics', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aus-range-'));
    try {
      const file = path.join(dir, 'mix.wav');
      const data = Buffer.alloc(2 * 1024 * 1024);
      for (let i = 0; i < data.length; i++) data[i] = i % 251;
      await writeFile(file, data);
      const response = await serveWavFile(file, new Request('http://localhost/mix', { headers: { Range: 'bytes=100-65635' } }), { revision: 4, tag: '"abcdef"' });
      expect(response.status).toBe(206);
      expect(response.headers.get('etag')).toBe('"abcdef"');
      expect(response.headers.get('content-range')).toBe(`bytes 100-65635/${data.length}`);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(data.subarray(100, 65636));
      const head = await serveWavFile(file, new Request('http://localhost/mix', { method: 'HEAD', headers: { Range: 'bytes=0-9' } }), { revision: 4, tag: '"abcdef"' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe(String(data.length));
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      const bad = await serveWavFile(file, new Request('http://localhost/mix', { headers: { Range: `bytes=${data.length}-` } }), { revision: 4, tag: '"abcdef"' });
      expect(bad.status).toBe(416);
      expect(bad.headers.get('content-range')).toBe(`bytes */${data.length}`);
      const stale = await serveWavFile(file, new Request('http://localhost/mix', { headers: { Range: 'bytes=0-9', 'If-Range': '"old"' } }), { revision: 4, tag: '"abcdef"' });
      expect(stale.status).toBe(200);
      await stale.body?.cancel();
      const conditional = await serveWavFile(file, new Request('http://localhost/mix', { headers: { 'If-None-Match': '"abcdef"' } }), { revision: 4, tag: '"abcdef"' });
      expect(conditional.status).toBe(304);
      const weakMatch = await serveWavFile(file, new Request('http://localhost/mix', { headers: { 'If-None-Match': 'W/"abcdef"' } }), { revision: 4, tag: '"abcdef"' });
      expect(weakMatch.status).toBe(304);
      const multiple = await serveWavFile(file, new Request('http://localhost/mix', { headers: { Range: 'bytes=0-9,20-29' } }), { revision: 4, tag: '"abcdef"' });
      expect(multiple.status).toBe(416);
      const suffix = await serveWavFile(file, new Request('http://localhost/mix', { headers: { Range: 'bytes=-12' } }), { revision: 4, tag: '"abcdef"' });
      expect(Buffer.from(await suffix.arrayBuffer())).toEqual(data.subarray(-12));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('closes the file when a streaming response is cancelled or aborted', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aus-range-close-'));
    try {
      const file = path.join(dir, 'mix.wav');
      await writeFile(file, Buffer.alloc(1024 * 1024));
      const cancelled = await serveWavFile(file, new Request('http://localhost/mix'));
      await cancelled.body!.cancel();
      const renamed = path.join(dir, 'renamed.wav');
      await rename(file, renamed);
      const abort = new AbortController();
      const response = await serveWavFile(renamed, new Request('http://localhost/mix', { signal: abort.signal }));
      const reader = response.body!.getReader();
      await reader.read();
      abort.abort(new Error('client disconnected'));
      await expect(reader.read()).rejects.toThrow('client disconnected');
      await rename(renamed, file);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('serves a silent stem without allocating the whole file', async () => {
    const response = serveSilentWav(new Request('http://localhost/stem', { headers: { Range: 'bytes=40-50' } }), { revision: 4, tag: '"sha-stem"' }, 48000 * 100, 48000);
    expect(response.status).toBe(206);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes).toHaveLength(11);
    expect(bytes.slice(4)).toEqual(new Uint8Array(7));
    expect(response.headers.get('content-range')).toBe(`bytes 40-50/${44 + 48000 * 100 * 4}`);
  });
});
