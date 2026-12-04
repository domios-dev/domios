/** Flowing-mode byte queue for pipe IPC (avoids Node 22 Windows readable-mode asyncIterator stalls). */
export function createByteReader(stream, eofMessage, onChunk) {
  const chunks = [];
  let pending = Buffer.alloc(0);
  let ended = false;
  let streamError = null;
  let wake = null;
  const notify = () => { if (wake) { const fn = wake; wake = null; fn(); } };
  stream.on('data', (chunk) => { chunks.push(chunk); onChunk?.(); notify(); });
  stream.on('end', () => { ended = true; notify(); });
  stream.on('error', (err) => { streamError = err; notify(); });
  async function readInto(target) {
    let offset = 0;
    while (offset < target.length) {
      while (!pending.length) {
        if (chunks.length) { pending = chunks.shift(); break; }
        if (streamError) throw streamError;
        if (ended) throw new Error(eofMessage);
        await new Promise((resolve) => { wake = resolve; });
      }
      const count = Math.min(target.length - offset, pending.length);
      pending.copy(target, offset, 0, count);
      pending = pending.subarray(count);
      offset += count;
    }
    return target;
  }
  return { readInto, readBytes: (size) => readInto(Buffer.allocUnsafe(size)) };
}

const WRITE_SLICE = 16384;

/** Write bytes in <=16 KiB slices respecting drain/close so Windows 64 KiB pipes never stall. */
export async function writeBytes(stream, data) {
  for (let offset = 0; offset < data.byteLength; offset += WRITE_SLICE) {
    const slice = data.subarray(offset, offset + WRITE_SLICE);
    if (stream.destroyed || stream.writableEnded) throw new Error('Stream closed during write.');
    if (!stream.write(slice)) {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          stream.off('drain', onDrain);
          stream.off('error', onErr);
          stream.off('close', onClose);
        };
        const onDrain = () => { cleanup(); resolve(); };
        const onErr = (err) => { cleanup(); reject(err); };
        const onClose = () => { cleanup(); reject(new Error('Stream closed during write.')); };
        stream.once('drain', onDrain);
        stream.once('error', onErr);
        stream.once('close', onClose);
      });
    }
  }
}
