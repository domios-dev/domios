import { decodeWav, encodeWav } from './wav';

/** Contract stems are dither-free 16-bit versions of the renderer's encoded stem. */
export function contractStemBytes(wav: Uint8Array): Uint8Array | undefined {
  const decoded=decodeWav(wav);
  if (decoded.channels.every(channel=>channel.every(sample=>sample===0))) return undefined;
  return encodeWav(decoded.channels,decoded.sampleRate,16);
}
