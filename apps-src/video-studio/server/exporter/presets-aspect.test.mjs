import { describe, expect, it } from 'vitest';
import {
  PRESET_CONFIGS,
  buildMasterVideoCodecArgs,
  resolveDestinationMetadata,
  resolveEffectivePreset,
  resolveExportDimensions,
} from './presets.mjs';

describe('aspect-aware master preset', () => {
  it.each([
    ['9:16', 1080, 1920, '9x16-master'],
    ['4:5', 1080, 1350, '4x5-master'],
    ['1:1', 1080, 1080, '1x1-master'],
    ['16:9', 1920, 1080, '16x9-master'],
  ])('masters a %s project at its own frame and names the file after it', (aspect, width, height, suffix) => {
    const cfg = resolveEffectivePreset(PRESET_CONFIGS.hero_16x9_master, aspect);
    expect(cfg).toMatchObject({ aspect, width, height, fileSuffix: suffix });
    expect(resolveExportDimensions(cfg, aspect)).toEqual({ width, height });
  });

  it('keeps the 4K master at 2x the aspect frame', () => {
    expect(resolveEffectivePreset(PRESET_CONFIGS.youtube_16x9_4k, '9:16')).toMatchObject({
      width: 2160,
      height: 3840,
      fileSuffix: '9x16-4k',
    });
  });

  it('leaves share presets fixed and honours explicit dimensions', () => {
    expect(resolveEffectivePreset(PRESET_CONFIGS.instagram_4x5_feed, '9:16')).toBe(PRESET_CONFIGS.instagram_4x5_feed);
    const cfg = resolveEffectivePreset(PRESET_CONFIGS.hero_16x9_master, '9:16');
    expect(resolveExportDimensions(cfg, '9:16', { width: 721, height: 1281 })).toEqual({ width: 722, height: 1282 });
  });

  it('reports the project aspect for master jobs', () => {
    expect(resolveDestinationMetadata('hero_16x9_master', [], '9:16').aspect).toBe('9:16');
    expect(resolveDestinationMetadata('short_9x16_cut', [], '16:9').aspect).toBe('9:16');
  });
});

describe('master codec arguments', () => {
  it('tag full BT.709 colour metadata and pick the H.264 level by frame size', () => {
    const hd = buildMasterVideoCodecArgs({ width: 1080, height: 1920 });
    for (const [flag, value] of [['-colorspace', 'bt709'], ['-color_trc', 'bt709'], ['-color_primaries', 'bt709']]) {
      expect(hd[hd.indexOf(flag) + 1]).toBe(value);
    }
    expect(hd[hd.indexOf('-level') + 1]).toBe('4.2');
    const uhd = buildMasterVideoCodecArgs({ width: 2160, height: 3840 });
    expect(uhd[uhd.indexOf('-level') + 1]).toBe('5.1');
  });
});
