import * as wavefile from 'wavefile';
// The package exposes ESM named exports to Vite and a CommonJS default to Node.
const WaveFile: typeof wavefile.WaveFile = Reflect.get(wavefile, 'WaveFile') ?? Reflect.get(wavefile, 'default')?.WaveFile;
import type { Pcm } from '../../../shared/contract';

export interface DecodedWav {
  pcm: Pcm;
  bitDepth: number;
  audioFormat: number;
  durationSec: number;
  channels: number;
  sampleRate: number;
}

export function isWavBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  return (
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

interface WaveFmtChunk {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  validBitsPerSample?: number;
  subformat?: number[];
}

interface WaveDataChunk {
  samples: Uint8Array;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe; // 65534

// KSDATAFORMAT_SUBTYPE base GUID tail: -0000-0010-8000-00aa00389b71 as 3 little-endian uint32s
const KS_GUID_TAIL_1 = 0x00100000;
const KS_GUID_TAIL_2 = 0xaa000080;
const KS_GUID_TAIL_3 = 0x719b3800;

function resolveExtensibleSubformat(subformat: number[] | undefined): 'pcm' | 'float' | null {
  if (!Array.isArray(subformat) || subformat.length < 4) return null;
  const g0 = subformat[0] >>> 0;
  const g1 = subformat[1] >>> 0;
  const g2 = subformat[2] >>> 0;
  const g3 = subformat[3] >>> 0;
  if (g1 !== KS_GUID_TAIL_1 || g2 !== KS_GUID_TAIL_2 || g3 !== KS_GUID_TAIL_3) {
    return null;
  }
  if (g0 === WAVE_FORMAT_PCM) return 'pcm';
  if (g0 === WAVE_FORMAT_IEEE_FLOAT) return 'float';
  return null;
}

function clampSample(v: number): number {
  return v > 1 ? 1 : v < -1 ? -1 : v;
}

function decodeRawDataBytes(
  dataBytes: Uint8Array,
  numChannels: number,
  bitsPerSample: number,
  isFloat: boolean,
): Float32Array[] {
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const frameCount = blockAlign > 0 ? Math.floor(dataBytes.byteLength / blockAlign) : 0;
  const dv = new DataView(dataBytes.buffer, dataBytes.byteOffset, dataBytes.byteLength);
  const channels: Float32Array[] = Array.from({ length: numChannels }, () => new Float32Array(frameCount));

  if (isFloat) {
    if (bitsPerSample === 32) {
      for (let i = 0; i < frameCount; i += 1) {
        const frameOff = i * blockAlign;
        for (let ch = 0; ch < numChannels; ch += 1) {
          channels[ch][i] = clampSample(dv.getFloat32(frameOff + ch * 4, true));
        }
      }
    } else {
      for (let i = 0; i < frameCount; i += 1) {
        const frameOff = i * blockAlign;
        for (let ch = 0; ch < numChannels; ch += 1) {
          channels[ch][i] = clampSample(dv.getFloat64(frameOff + ch * 8, true));
        }
      }
    }
    return channels;
  }

  if (bitsPerSample === 16) {
    for (let i = 0; i < frameCount; i += 1) {
      const frameOff = i * blockAlign;
      for (let ch = 0; ch < numChannels; ch += 1) {
        channels[ch][i] = clampSample(dv.getInt16(frameOff + ch * 2, true) / 32768);
      }
    }
  } else if (bitsPerSample === 24) {
    for (let i = 0; i < frameCount; i += 1) {
      const frameOff = i * blockAlign;
      for (let ch = 0; ch < numChannels; ch += 1) {
        const off = frameOff + ch * 3;
        const b0 = dataBytes[off];
        const b1 = dataBytes[off + 1];
        const b2 = dataBytes[off + 2];
        const signed = (b0 | (b1 << 8) | ((b2 << 24) >> 8));
        channels[ch][i] = clampSample(signed / 8388608);
      }
    }
  } else if (bitsPerSample === 32) {
    for (let i = 0; i < frameCount; i += 1) {
      const frameOff = i * blockAlign;
      for (let ch = 0; ch < numChannels; ch += 1) {
        channels[ch][i] = clampSample(dv.getInt32(frameOff + ch * 4, true) / 2147483648);
      }
    }
  } else {
    for (let i = 0; i < frameCount; i += 1) {
      const frameOff = i * blockAlign;
      for (let ch = 0; ch < numChannels; ch += 1) {
        channels[ch][i] = clampSample((dataBytes[frameOff + ch] - 128) / 128);
      }
    }
  }

  return channels;
}

export function decodeWav(bytes: Uint8Array): DecodedWav {
  if (!isWavBytes(bytes)) {
    throw new Error('Input bytes are not a valid RIFF WAVE file.');
  }

  const wav = new WaveFile(bytes);
  const fmt = wav.fmt as unknown as WaveFmtChunk;
  const sampleRate = Number(fmt.sampleRate);
  const numChannels = Number(fmt.numChannels);
  const bitsPerSample = Number(fmt.bitsPerSample);
  const audioFormat = Number(fmt.audioFormat);

  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isFinite(numChannels) || numChannels <= 0) {
    throw new Error('Invalid WAV header metadata.');
  }

  if (audioFormat === WAVE_FORMAT_EXTENSIBLE) {
    const subKind = resolveExtensibleSubformat(fmt.subformat);
    const validPcm = subKind === 'pcm' && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
    const validFloat = subKind === 'float' && (bitsPerSample === 32 || bitsPerSample === 64);
    if (!validPcm && !validFloat) {
      const subTag = Array.isArray(fmt.subformat) && fmt.subformat.length > 0 ? fmt.subformat[0] : 'unknown';
      throw new Error(
        `Unsupported WAV format (audioFormat=${audioFormat}, subFormat=${subTag}, bitsPerSample=${bitsPerSample}).`,
      );
    }

    const dataChunk = wav.data as unknown as WaveDataChunk;
    const rawBytes =
      dataChunk?.samples instanceof Uint8Array
        ? dataChunk.samples
        : new Uint8Array(dataChunk?.samples ?? []);
    const channels = decodeRawDataBytes(rawBytes, numChannels, bitsPerSample, validFloat);
    const frameCount = channels[0]?.length ?? 0;
    return {
      pcm: { sampleRate, channels },
      bitDepth: bitsPerSample,
      audioFormat: validFloat ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM,
      durationSec: frameCount / sampleRate,
      channels: numChannels,
      sampleRate,
    };
  }

  const supportedInt =
    audioFormat === WAVE_FORMAT_PCM &&
    (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32 || bitsPerSample === 8);
  const supportedFloat =
    audioFormat === WAVE_FORMAT_IEEE_FLOAT && (bitsPerSample === 32 || bitsPerSample === 64);
  if (!supportedInt && !supportedFloat) {
    throw new Error(`Unsupported WAV format (audioFormat=${audioFormat}, bitsPerSample=${bitsPerSample}).`);
  }

  const rawSamples = wav.getSamples(false, Float64Array) as Float64Array | Float64Array[];
  const channelArrays: Float64Array[] =
    numChannels === 1
      ? [rawSamples instanceof Float64Array ? rawSamples : rawSamples[0]]
      : (rawSamples as Float64Array[]);

  const frameCount = channelArrays[0]?.length ?? 0;
  const channels: Float32Array[] = [];

  for (let ch = 0; ch < numChannels; ch += 1) {
    const src = channelArrays[ch] ?? new Float64Array(frameCount);
    const out = new Float32Array(frameCount);

    if (audioFormat === WAVE_FORMAT_IEEE_FLOAT) {
      for (let i = 0; i < frameCount; i += 1) {
        out[i] = clampSample(src[i]);
      }
    } else if (bitsPerSample === 8) {
      for (let i = 0; i < frameCount; i += 1) {
        out[i] = (src[i] - 128) / 128;
      }
    } else {
      const denom = Math.pow(2, bitsPerSample - 1);
      for (let i = 0; i < frameCount; i += 1) {
        out[i] = clampSample(src[i] / denom);
      }
    }
    channels.push(out);
  }

  const durationSec = frameCount / sampleRate;
  return {
    pcm: { sampleRate, channels },
    bitDepth: bitsPerSample,
    audioFormat,
    durationSec,
    channels: numChannels,
    sampleRate,
  };
}

export function encodeWav(pcm: Pcm, bitDepth: '16' | '24' | '32' | '32f' = '24'): Uint8Array {
  const wav = new WaveFile();
  const numChannels = pcm.channels.length;
  const frameCount = pcm.channels[0]?.length ?? 0;

  if (bitDepth === '32f') {
    const data = pcm.channels.map((ch) => Float32Array.from(ch));
    wav.fromScratch(numChannels, pcm.sampleRate, '32f', numChannels === 1 ? data[0] : data);
    return wav.toBuffer();
  }

  const bits = Number(bitDepth);
  const scale = Math.pow(2, bits - 1);
  const maxPos = scale - 1;
  const minNeg = -scale;

  const data = pcm.channels.map((ch) => {
    const arr = new Float64Array(frameCount);
    for (let i = 0; i < frameCount; i += 1) {
      const clamped = Math.max(-1, Math.min(1, ch[i]));
      const scaled = Math.round(clamped * scale);
      arr[i] = scaled > maxPos ? maxPos : scaled < minNeg ? minNeg : scaled;
    }
    return arr;
  });

  wav.fromScratch(numChannels, pcm.sampleRate, bitDepth, numChannels === 1 ? data[0] : data);
  return wav.toBuffer();
}

export function computePeaks(pcm: Pcm, px: number): Array<[number, number]> {
  const buckets = Math.max(1, Math.min(8192, Math.floor(px)));
  const numChannels = pcm.channels.length;
  const frameCount = pcm.channels[0]?.length ?? 0;
  const peaks: Array<[number, number]> = [];

  if (frameCount === 0 || numChannels === 0) {
    for (let b = 0; b < buckets; b += 1) {
      peaks.push([0, 0]);
    }
    return peaks;
  }

  for (let b = 0; b < buckets; b += 1) {
    const start = Math.floor((b * frameCount) / buckets);
    const end = Math.max(start + 1, Math.floor(((b + 1) * frameCount) / buckets));
    let minVal = 1;
    let maxVal = -1;
    for (let i = start; i < end && i < frameCount; i += 1) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch += 1) {
        sum += pcm.channels[ch][i];
      }
      const v = sum / numChannels;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    if (minVal > maxVal) {
      peaks.push([0, 0]);
    } else {
      peaks.push([Math.round(minVal * 10000) / 10000, Math.round(maxVal * 10000) / 10000]);
    }
  }
  return peaks;
}

export function slicePcm(pcm: Pcm, startSec: number, endSec: number): Pcm {
  const frameCount = pcm.channels[0]?.length ?? 0;
  const startFrame = Math.max(0, Math.min(frameCount, Math.round(startSec * pcm.sampleRate)));
  const endFrame = Math.max(startFrame, Math.min(frameCount, Math.round(endSec * pcm.sampleRate)));
  const channels = pcm.channels.map((ch) => ch.slice(startFrame, endFrame));
  return { sampleRate: pcm.sampleRate, channels };
}
