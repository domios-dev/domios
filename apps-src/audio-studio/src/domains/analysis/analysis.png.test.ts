import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { drawSpectrogramRgba, freqToY, SPEC_MIN_HZ } from './core/draw-spectrogram';
import { drawWaveformRgba } from './core/draw-waveform';
import { decodePngToRgba, encodeRgbaToPng } from './core/png';
import { computeStft, downmixToMono } from './core/stft';
import { make220HzFixture } from './test-fixtures';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('spectrogram and waveform PNG renderers', () => {
  const { pcm } = make220HzFixture();
  const mono = downmixToMono(pcm);
  const stft = computeStft(mono, pcm.sampleRate);

  it('produces valid spectrogram PNG of requested size with brightest row at 220 Hz (±1 px)', () => {
    const width = 640;
    const height = 256;
    const rgba = drawSpectrogramRgba(stft, { width, height });
    const pngBytes = encodeRgbaToPng(rgba);

    // Valid PNG magic header
    expect(Array.from(pngBytes.subarray(0, 8))).toEqual(PNG_MAGIC);

    // Decodable with exact requested dimensions
    const decoded = decodePngToRgba(pngBytes);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);

    // Find brightest row (mean luminance across columns)
    let brightestRow = -1;
    let bestLum = -1;
    for (let y = 0; y < height; y++) {
      let rowLum = 0;
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        rowLum += 0.299 * decoded.data[off] + 0.587 * decoded.data[off + 1] + 0.114 * decoded.data[off + 2];
      }
      if (rowLum > bestLum) {
        bestLum = rowLum;
        brightestRow = y;
      }
    }

    const expectedRow = Math.round(freqToY(220, height, SPEC_MIN_HZ, pcm.sampleRate / 2));
    expect(Math.abs(brightestRow - expectedRow)).toBeLessThanOrEqual(1);
  });

  it('produces valid waveform PNG of requested size', () => {
    const width = 512;
    const height = 128;
    const rgba = drawWaveformRgba(mono, { width, height, sampleRate: pcm.sampleRate });
    const pngBytes = encodeRgbaToPng(rgba);

    expect(Array.from(pngBytes.subarray(0, 8))).toEqual(PNG_MAGIC);
    const decoded = decodePngToRgba(pngBytes);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
  });

  it('produces byte-identical PNGs for identical input', () => {
    const spec1 = encodeRgbaToPng(drawSpectrogramRgba(stft, { width: 400, height: 180 }));
    const spec2 = encodeRgbaToPng(drawSpectrogramRgba(stft, { width: 400, height: 180 }));
    expect(sha256(spec1)).toBe(sha256(spec2));

    const wave1 = encodeRgbaToPng(drawWaveformRgba(mono, { width: 400, height: 100, sampleRate: pcm.sampleRate }));
    const wave2 = encodeRgbaToPng(drawWaveformRgba(mono, { width: 400, height: 100, sampleRate: pcm.sampleRate }));
    expect(sha256(wave1)).toBe(sha256(wave2));
  });
});
