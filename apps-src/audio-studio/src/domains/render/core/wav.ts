export type BitDepth = 16 | 24 | 32;

export interface DecodedWav {
  sampleRate: number;
  channels: Float64Array[];
  bits: BitDepth;
  formatTag: number;
  frames: number;
}

/**
 * Deterministic RIFF/WAVE encoder with fixed 44-byte canonical header (no
 * timestamps or metadata chunks) and dither-free rounding.
 *
 * Self-contained (no outer helper dependencies) so it can be executed verbatim
 * both directly and inside a `node:worker_threads` worker.
 */
export function encodeWav(
  channels: ReadonlyArray<ArrayLike<number>>,
  sampleRate: number,
  bits: BitDepth = 24,
): Uint8Array {
  const numChannels = channels.length;
  const frames = numChannels > 0 ? channels[0].length : 0;
  const bytesPerSample = bits === 16 ? 2 : bits === 24 ? 3 : 4;
  const formatTag = bits === 32 ? 3 : 1; // 1 = PCM, 3 = IEEE float
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = frames * blockAlign;
  const totalBytes = 44 + dataBytes;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // "RIFF"
  out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46;
  view.setUint32(4, 36 + dataBytes, true);
  // "WAVE"
  out[8] = 0x57; out[9] = 0x41; out[10] = 0x56; out[11] = 0x45;
  // "fmt "
  out[12] = 0x66; out[13] = 0x6d; out[14] = 0x74; out[15] = 0x20;
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, formatTag, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  // "data"
  out[36] = 0x64; out[37] = 0x61; out[38] = 0x74; out[39] = 0x61;
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  if (bits === 16) {
    for (let i = 0; i < frames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const raw = channels[ch][i];
        const v = Number.isFinite(raw) ? (raw < -1 ? -1 : raw > 1 ? 1 : raw) : 0;
        let s = Math.round(v * 32767);
        if (s > 32767) s = 32767;
        else if (s < -32768) s = -32768;
        view.setInt16(offset, s, true);
        offset += 2;
      }
    }
  } else if (bits === 24) {
    for (let i = 0; i < frames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const raw = channels[ch][i];
        const v = Number.isFinite(raw) ? (raw < -1 ? -1 : raw > 1 ? 1 : raw) : 0;
        let s = Math.round(v * 8388607);
        if (s > 8388607) s = 8388607;
        else if (s < -8388608) s = -8388608;
        out[offset] = s & 0xff;
        out[offset + 1] = (s >> 8) & 0xff;
        out[offset + 2] = (s >> 16) & 0xff;
        offset += 3;
      }
    }
  } else {
    for (let i = 0; i < frames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const raw = channels[ch][i];
        const v = Number.isFinite(raw) ? raw : 0;
        view.setFloat32(offset, v, true);
        offset += 4;
      }
    }
  }

  return out;
}

/**
 * Decode a RIFF/WAVE buffer (16/24-bit PCM or 32-bit IEEE float) into Float64 channels.
 */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  if (bytes.byteLength < 44) {
    throw new Error('WAV buffer too short');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE buffer');
  }

  let formatTag = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === 'fmt ') {
      formatTag = view.getUint16(body, true);
      numChannels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = size;
      break;
    }
    pos = body + size + (size & 1);
  }

  if (dataOffset < 0 || numChannels <= 0 || sampleRate <= 0) {
    throw new Error('Invalid or incomplete WAV chunks');
  }
  if (bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}`);
  }
  const bytesPerSample = bitsPerSample / 8;
  const frames = Math.floor(dataSize / (numChannels * bytesPerSample));
  const channels: Float64Array[] = Array.from({ length: numChannels }, () => new Float64Array(frames));

  let off = dataOffset;
  if (formatTag === 1 && bitsPerSample === 16) {
    for (let i = 0; i < frames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getInt16(off, true) / 32767;
        off += 2;
      }
    }
  } else if (formatTag === 1 && bitsPerSample === 24) {
    for (let i = 0; i < frames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        let s = bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16);
        if (s & 0x800000) s |= ~0xffffff;
        channels[ch][i] = s / 8388607;
        off += 3;
      }
    }
  } else if (formatTag === 3 && bitsPerSample === 32) {
    for (let i = 0; i < frames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getFloat32(off, true);
        off += 4;
      }
    }
  } else {
    throw new Error(`Unsupported WAV formatTag=${formatTag} bits=${bitsPerSample}`);
  }

  return {
    sampleRate,
    channels,
    bits: bitsPerSample as BitDepth,
    formatTag,
    frames,
  };
}
