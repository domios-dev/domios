import { open, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { etag as makeEtag } from 'etag';
import { parse as parseRange } from 'range-parser';
import { isFresh, rangeAllowed } from './http-cache';

export interface MediaOptions { revision?: number; tag?: string; cacheControl?: string; contentType?: string; expectedFile?: { dev: number; ino: number; size: number; mtimeMs: number } }
interface Selection { status: 200 | 206; headers: Headers; start: number; end: number }

function select(request: Request, size: number, tag: string, options: MediaOptions): Selection | Response {
  const headers = new Headers({ 'Content-Type': options.contentType ?? 'audio/wav', 'Accept-Ranges': 'bytes', ETag: tag });
  if (options.revision !== undefined) headers.set('X-Aus-Revision', String(options.revision));
  if (options.cacheControl) headers.set('Cache-Control', options.cacheControl);
  if (isFresh(request, tag)) return new Response(null, { status: 304, headers });
  let range: { start: number; end: number } | undefined;
  const rawRange = request.method === 'HEAD' ? null : request.headers.get('range');
  if (rawRange && rangeAllowed(request, tag)) {
    const parsed = parseRange(size, rawRange.trim());
    if (parsed.code !== 0 || parsed.type !== 'bytes' || parsed.ranges.length !== 1) {
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    range = parsed.ranges[0];
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  headers.set('Content-Length', String(range ? end - start + 1 : size));
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  return { status: range ? 206 : 200, headers, start, end };
}

export async function serveWavFile(file: string, request: Request, options: MediaOptions = {}): Promise<Response> {
  const isHead = request.method === 'HEAD';
  const handle = isHead && !options.expectedFile ? null : await open(file, 'r');
  try {
    const info = handle ? await handle.stat() : await stat(file);
    if (!info.isFile()) { const error = new Error('Not a file') as NodeJS.ErrnoException; error.code = 'ENOENT'; throw error; }
    const expected = options.expectedFile;
    if (expected && (info.dev !== expected.dev || info.ino !== expected.ino || info.size !== expected.size || info.mtimeMs !== expected.mtimeMs)) {
      const error = new Error('Export changed; export it again.') as NodeJS.ErrnoException; error.code = 'ESTALE'; throw error;
    }
    const selection = select(request, info.size, options.tag ?? makeEtag(info), options);
    if (selection instanceof Response) { await handle?.close(); return selection; }
    if (isHead || info.size === 0) { await handle?.close(); return new Response(null, { status: selection.status, headers: selection.headers }); }
    const stream = handle!.createReadStream({ start: selection.start, end: selection.end, autoClose: true });
    const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
    const abort = () => stream.destroy(request.signal.reason instanceof Error ? request.signal.reason : undefined);
    stream.once('close', () => request.signal.removeEventListener('abort', abort));
    if (request.signal.aborted) abort();
    else request.signal.addEventListener('abort', abort, { once: true });
    return new Response(body, { status: selection.status, headers: selection.headers });
  } catch (error) {
    await handle?.close().catch(() => {});
    throw error;
  }
}

export function serveWavBytes(bytes: Uint8Array, request: Request, options: MediaOptions & { tag: string }): Response {
  const selection = select(request, bytes.length, options.tag, options);
  if (selection instanceof Response) return selection;
  return new Response(request.method === 'HEAD' ? null : bytes.slice(selection.start, selection.end + 1), { status: selection.status, headers: selection.headers });
}

export function serveSilentWav(request: Request, options: MediaOptions & { tag: string }, frames: number, sampleRate: number): Response {
  const size = 44 + frames * 4;
  const selection = select(request, size, options.tag, options);
  if (selection instanceof Response) return selection;
  if (request.method === 'HEAD') return new Response(null, { status: selection.status, headers: selection.headers });
  // The format requires a 44-byte WAV header; the remainder is generated in bounded zero blocks.
  const header = new Uint8Array(44); const view = new DataView(header.buffer);
  header.set(new TextEncoder().encode('RIFF'), 0); view.setUint32(4, size - 8, true); header.set(new TextEncoder().encode('WAVEfmt '), 8);
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  header.set(new TextEncoder().encode('data'), 36); view.setUint32(40, size - 44, true);
  let position = selection.start;
  const stream = new ReadableStream<Uint8Array>({ pull(controller) {
    if (position > selection.end) { controller.close(); return; }
    const length = Math.min(65536, selection.end - position + 1); const chunk = new Uint8Array(length);
    if (position < header.length) chunk.set(header.subarray(position, Math.min(header.length, position + length)));
    position += length; controller.enqueue(chunk);
  } });
  return new Response(stream, { status: selection.status, headers: selection.headers });
}
