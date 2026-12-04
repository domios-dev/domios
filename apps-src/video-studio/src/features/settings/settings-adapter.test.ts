import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  EngineManifestDetail,
  SettingsView,
  deriveAspectRatioFromDimensions,
  formatEngineParamMeta,
  getDeclaredEngineCapabilities,
  humanizeManifestKey,
  normalizeServerConfigToSettings,
  serializeSettingsToServerConfig,
  validateEngineManifest,
  type EngineManifest,
} from './SettingsView';

const FAKE_UNUSUAL_ADAPTER: EngineManifest = {
  id: 'fake-motion-adapter',
  name: 'Fake Motion Adapter',
  adapterType: 'custom-rpc',
  version: '0.4.0',
  structureKinds: ['depth-sequence', 'motion-trajectory'],
  inputs: [
    {
      id: 'start_frame',
      label: 'Start keyframe',
      kind: 'image',
      required: true,
    },
    {
      id: 'depth_pass',
      label: 'Depth pass sequence',
      kind: 'depth-sequence',
      required: false,
      multiple: true,
    },
  ],
  promptBlocks: [
    { id: 'scene', label: 'Scene direction', role: 'primary', required: true },
    { id: 'camera', label: 'Camera motion', role: 'motion', required: false },
    { id: 'avoid', label: 'Negative constraints', role: 'negative', required: false },
  ],
  params: {
    frame_count: {
      label: 'Frame count',
      type: 'integer',
      min: 4,
      max: 96,
      step: 4,
      unit: 'frames',
      default: 48,
    },
    guidance_mode: {
      label: 'Guidance mode',
      type: 'enum',
      options: ['strict', 'balanced', 'loose'],
      default: 'balanced',
    },
  },
  outputs: [{ id: 'clip', label: 'Rendered clip', kind: 'video', format: 'mp4' }],
  transport: {
    type: 'mesh-rpc',
    endpoint: 'mesh://worker-peer/adapter',
    timeoutSec: 300,
    secretName: 'ADAPTER_AUTH_TOKEN',
  },
  capabilities: {
    progress: true,
    eta: false,
    cancel: false,
  },
  recipes: [
    { id: 'rec_1', name: 'Draft pass' },
    { id: 'rec_2', name: 'Final pass' },
  ],
};

describe('Settings engine adapter manifest validation & rendering', () => {
  it('validates a fake adapter manifest with 2 structure kinds, 3 prompt blocks, integer range + unit, no ETA, and no cancel', () => {
    const result = validateEngineManifest(FAKE_UNUSUAL_ADAPTER);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);

    const declaredCaps = getDeclaredEngineCapabilities(FAKE_UNUSUAL_ADAPTER);
    expect(declaredCaps.map((c) => c.key)).toEqual(['progress']);
    expect(declaredCaps.some((c) => c.key === 'eta')).toBe(false);
    expect(declaredCaps.some((c) => c.key === 'cancel')).toBe(false);

    expect(formatEngineParamMeta(FAKE_UNUSUAL_ADAPTER.params!.frame_count)).toContain(
      '4–96 frames',
    );
  });

  it('renders declared structure kinds, prompt blocks, slots, integer range + unit, and secret request button while hiding undeclared capabilities', () => {
    const html = renderToStaticMarkup(
      React.createElement(EngineManifestDetail, {
        manifest: FAKE_UNUSUAL_ADAPTER,
        recipes: FAKE_UNUSUAL_ADAPTER.recipes,
      }),
    );

    // Status valid
    expect(html).toContain('Valid');

    // 2 structure kinds
    expect(html).toContain('depth-sequence');
    expect(html).toContain('motion-trajectory');

    // 3 prompt blocks
    expect(html).toContain('Scene direction');
    expect(html).toContain('Camera motion');
    expect(html).toContain('Negative constraints');

    // Declared input slots & integer range + unit
    expect(html).toContain('Start keyframe');
    expect(html).toContain('Depth pass sequence');
    expect(html).toContain('Frame count');
    expect(html).toContain('4–96 frames');

    // Declared capability shown; undeclared/false capabilities strictly hidden
    expect(html).toContain('Progress updates');
    expect(html).not.toContain('Estimated time remaining');
    expect(html).not.toContain('Cancel running job');
    expect(html).not.toContain('data-capability="eta"');
    expect(html).not.toContain('data-capability="cancel"');

    // Zero secret paste fields: uses secret reference + Request secret button
    expect(html).toContain('Uses secret');
    expect(html).toContain('ADAPTER_AUTH_TOKEN');
    expect(html).toContain('Request secret');
    expect(html).not.toContain('type="password"');
  });

  it('renders all 8 Settings sections and reports JSON-pointer validation errors for invalid manifests', () => {
    const brokenManifest = {
      id: '',
      name: 'Broken adapter',
      adapterType: 'http-json',
      version: '0.1.0',
      params: {
        frame_count: {
          type: 'integer',
          min: 60,
          max: 12,
          unit: 'frames',
        },
      },
      outputs: [],
      transport: { type: '' },
    };

    const validation = validateEngineManifest(brokenManifest);
    expect(validation.valid).toBe(false);
    expect(validation.errors.map((e) => e.pointer)).toEqual(
      expect.arrayContaining(['/id', '/params/frame_count/max', '/outputs', '/transport/type']),
    );

    const html = renderToStaticMarkup(
      React.createElement(SettingsView, {
        onClose: () => {},
        initialSection: 'engines',
        initialEngines: [
          {
            manifest: brokenManifest as unknown as EngineManifest,
            validation,
          },
        ],
      }),
    );

    // All 8 navigation sections present in sentence case
    for (const label of [
      'Project',
      'Libraries',
      'Render nodes',
      'Engines',
      'Gates',
      'Destinations',
      'Delivery',
      'Import',
    ]) {
      expect(html).toContain(label);
    }

    // Invalid dot+word status and JSON-pointer Details list rendered
    expect(html).toContain('Invalid');
    expect(html).toContain('Details');
    expect(html).toContain('/params/frame_count/max');
    expect(html).toContain('/transport/type');
    expect(html).not.toContain('type="password"');
  });

  it('preserves unexposed server config fields on normalize/serialize round-trip and derives aspect & labels cleanly', () => {
    const raw = {
      project: {
        root: './projects',
        defaultFps: 24,
        defaultDestination: 'custom_1',
        musicLockFileName: 'music.lock',
        sequenceIndexBase: 0,
        keyframeIndexBase: 1,
      },
      destinations: [
        {
          id: 'custom_1',
          name: 'Custom Cinema',
          width: 1080,
          height: 1920,
          fps: 24,
          targetLufs: -16,
          truePeakDbtp: -1.5,
          scaleFilter: 'bicubic',
          writeFinishJson: true,
          softSubtitles: true,
          blurredFill: true,
          includeReveal: true,
          template: false,
        },
      ],
    };
    const normalized = normalizeServerConfigToSettings(raw);
    const serialized = serializeSettingsToServerConfig(normalized) as {
      project: Record<string, unknown>;
      destinations: Array<Record<string, unknown>>;
    };
    expect(serialized.project.sequenceIndexBase).toBe(0);
    expect(serialized.project.keyframeIndexBase).toBe(1);
    expect(serialized.destinations[0].scaleFilter).toBe('bicubic');
    expect(serialized.destinations[0].writeFinishJson).toBe(true);
    expect(serialized.destinations[0].softSubtitles).toBe(true);
    expect(serialized.destinations[0].aspect).toBe('9:16');

    expect(deriveAspectRatioFromDimensions(1920, 1080)).toBe('16:9');
    expect(deriveAspectRatioFromDimensions(1080, 1350)).toBe('4:5');
    expect(humanizeManifestKey('reference_frame')).toBe('Reference frame');
  });
});
