import { planOutputReplay, type OutputBytesFrame, type OutputCursor } from "./outputReplay";

const SLAB_SIZE = 16 * 1024;

interface ChunkEntry {
  buffer: Uint8Array;
  start: number;
  end: number;
}

interface Retained extends Omit<OutputBytesFrame, "bytes"> {
  chunks: ChunkEntry[];
  size: number;
}

export class OutputRetention {
  private tabs = new Map<string, Retained>();
  constructor(private capacity = 2 * 1024 * 1024) {}
  clear() { this.tabs.clear(); }
  delete(tabId: string) { this.tabs.delete(tabId); }
  prune(liveTabIds: ReadonlySet<string>) {
    for (const tabId of this.tabs.keys()) {
      if (!liveTabIds.has(tabId)) this.tabs.delete(tabId);
    }
  }
  append(tabId: string, frame: OutputBytesFrame) {
    const old = this.tabs.get(tabId);
    const sameRing = old?.boot === frame.boot && old.ptyId === frame.ptyId;
    const retained = sameRing ? old : { boot: frame.boot, ptyId: frame.ptyId, offset: 0, chunks: [], size: 0 };
    const next = planOutputReplay(sameRing ? old : undefined, frame);
    if (next.bytes.length === 0) return;
    const start = frame.offset - next.bytes.length;
    if (sameRing && start > old.offset) { retained.chunks = []; retained.size = 0; }
    // Pack small PTY frames into reusable slabs to avoid retaining hundreds of tiny ArrayBuffers.
    const incoming = next.bytes;
    let written = 0;
    while (written < incoming.length) {
      const last = retained.chunks[retained.chunks.length - 1];
      const tailFree = last ? last.buffer.length - last.end : 0;
      if (last && tailFree > 0) {
        const take = Math.min(tailFree, incoming.length - written);
        last.buffer.set(incoming.subarray(written, written + take), last.end);
        last.end += take;
        written += take;
      } else {
        const remaining = incoming.length - written;
        if (remaining >= SLAB_SIZE) {
          const slice = written === 0 ? incoming : incoming.slice(written);
          retained.chunks.push({ buffer: slice, start: 0, end: slice.length });
          written = incoming.length;
        } else {
          const slab = new Uint8Array(Math.min(SLAB_SIZE, Math.max(this.capacity, remaining)));
          slab.set(incoming.subarray(written), 0);
          retained.chunks.push({ buffer: slab, start: 0, end: remaining });
          written = incoming.length;
        }
      }
    }
    retained.size += incoming.length;
    Object.assign(retained, next.cursor);
    while (retained.size > this.capacity) {
      const first = retained.chunks[0];
      const firstLen = first.end - first.start;
      const remove = Math.min(firstLen, retained.size - this.capacity);
      retained.size -= remove;
      if (remove === firstLen) retained.chunks.shift();
      else first.start += remove;
    }
    this.tabs.set(tabId, retained);
  }
  snapshot(tabId: string, cursor?: OutputCursor): OutputBytesFrame | undefined {
    const retained = this.tabs.get(tabId);
    if (!retained) return;
    const sameRing = cursor?.boot === retained.boot && cursor.ptyId === retained.ptyId;
    let skip = sameRing ? Math.min(retained.size, Math.max(0, cursor.offset - (retained.offset - retained.size))) : 0;
    const bytes = new Uint8Array(retained.size - skip);
    let index = 0;
    if (bytes.length) {
      for (const chunk of retained.chunks) {
        const len = chunk.end - chunk.start;
        if (skip >= len) { skip -= len; continue; }
        const tail = chunk.buffer.subarray(chunk.start + skip, chunk.end);
        bytes.set(tail, index);
        index += tail.length;
        skip = 0;
      }
    }
    return { boot: retained.boot, ptyId: retained.ptyId, offset: retained.offset, bytes };
  }
}
