import { PNG } from 'pngjs';
import type { RgbaImage } from './draw-spectrogram';

/**
 * Deterministically encode an RGBA buffer into a valid PNG byte array using pngjs.
 * Identical input produces byte-identical PNG output.
 */
export function encodeRgbaToPng(image: RgbaImage): Uint8Array {
  const expectedLen = image.width * image.height * 4;
  if (image.data.length !== expectedLen) {
    throw new Error(
      `RGBA buffer length mismatch: expected ${expectedLen} (${image.width}x${image.height}x4), got ${image.data.length}`,
    );
  }

  const png = new PNG({
    width: image.width,
    height: image.height,
    colorType: 6,
    bitDepth: 8,
    inputColorType: 6,
    inputHasAlpha: true,
    filterType: 4,
  });

  // Copy into PNG's internal Buffer
  png.data = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);

  const buf = PNG.sync.write(png, {
    colorType: 6,
    bitDepth: 8,
    filterType: 4,
    deflateLevel: 6,
  });

  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Decode a PNG byte array back to an RgbaImage (used for verification/tests).
 */
export function decodePngToRgba(bytes: Uint8Array): RgbaImage {
  const parsed = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return {
    width: parsed.width,
    height: parsed.height,
    data: new Uint8ClampedArray(parsed.data.buffer, parsed.data.byteOffset, parsed.data.byteLength),
  };
}
