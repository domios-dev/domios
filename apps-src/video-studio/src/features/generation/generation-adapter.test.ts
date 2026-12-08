import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AdapterGenerationSection,
  AdapterReferencesSection,
  ShotCardInspectorSection,
} from '../../components/InspectorPanel';
import { GenerationQueuePopover } from './GenerationQueuePopover';
import { RefPreviewPopover } from './RefPreviewPopover';
import {
  buildGenerationBoxDisplay,
  buildGenerationQueueGroups,
  resolveClipReferences,
  resolveGenerationParameters,
  resolveGenerationPromptBlocks,
  resolveShotCardDisplay,
  type GenerationEngineManifest,
} from './generation-adapter';
import { createEmptyProjectState, type ClipRef, type RenderNodeConfig, type TimelineClip } from '../../shared/schema';

const FAKE_RESTRICTED_ADAPTER: GenerationEngineManifest = {
  id: 'synth-prism-v0',
  name: 'Synthetic Prism Renderer',
  version: '0.9.0',
  inputs: [
    {
      id: 'anchor_plate',
      name: 'Original reference',
      kind: 'reference_image',
      role: 'original_reference',
      cardinality: 'single',
      required: true,
    },
    {
      id: 'lidar_sweep',
      name: 'Volumetric voxel guide',
      kind: 'structure_video',
      role: 'voxel_guide',
      cardinality: 'single',
      required: false,
    },
    {
      id: 'anchor_kf',
      name: 'Control keyframe',
      kind: 'keyframes',
      role: 'keyframe',
      cardinality: 'multiple',
      required: false,
    },
  ],
  promptBlocks: [
    { id: 'subject_brief', label: 'Subject direction', role: 'primary', required: true },
    { id: 'lighting_notes', label: 'Lighting script', role: 'lighting', required: false },
    { id: 'exclude_list', label: 'Avoidance rules', role: 'negative', required: false },
  ],
  parameters: [
    {
      id: 'sample_steps',
      label: 'Diffusion passes',
      type: 'integer',
      default: 24,
      min: 8,
      max: 64,
      step: 4,
      unit: 'steps',
    },
    {
      id: 'shutter_angle',
      label: 'Shutter angle',
      type: 'number',
      default: 180,
      min: 45,
      max: 360,
      unit: 'deg',
    },
    {
      id: 'motion_curve',
      label: 'Motion profile',
      type: 'enum',
      default: 'smooth',
      options: ['linear', 'smooth', 'snappy'],
    },
    {
      id: 'temporal_lock',
      label: 'Temporal lock',
      type: 'boolean',
      default: true,
    },
  ],
  capabilities: {
    progress: false,
    eta: false,
    liveThumbnail: false,
    cancel: false,
  },
  recipes: [
    {
      id: 'rec_draft',
      name: 'Standard draft',
      params: {
        sample_steps: 24,
        shutter_angle: 180,
        motion_curve: 'smooth',
        temporal_lock: true,
      },
    },
  ],
};

const FULL_CAPABILITY_ADAPTER: GenerationEngineManifest = {
  id: 'synth-flow-v1',
  name: 'Synthetic Flow Engine',
  version: '1.2.0',
  inputs: [
    {
      id: 'orig',
      name: 'Original reference',
      kind: 'reference_image',
      role: 'original_reference',
      required: true,
    },
  ],
  parameters: [
    { id: 'steps', label: 'Steps', type: 'integer', default: 30, unit: 'steps' },
  ],
  capabilities: {
    progress: true,
    eta: true,
    liveThumbnail: true,
    cancel: true,
  },
  recipes: [
    { id: 'hero', name: 'Hero pass', params: { steps: 30 } },
  ],
};

const CONFIGURED_NODES: RenderNodeConfig[] = [
  {
    id: 'node_west',
    name: 'Studio Node A',
    address: 'http://127.0.0.1:9011',
    engines: ['synth-flow-v1', 'synth-prism-v0'],
    concurrency: 2,
    gpuLabel: 'Accelerator 24GB',
    status: 'online',
  },
  {
    id: 'node_east',
    name: 'Studio Node B',
    address: 'http://127.0.0.1:9012',
    engines: ['synth-flow-v1'],
    concurrency: 1,
    gpuLabel: 'Accelerator 16GB',
    status: 'offline',
  },
];

function makeClip(overrides: Partial<TimelineClip>): TimelineClip {
  return {
    id: 'clip_gen_1',
    trackId: 'trk_video_1',
    mediaId: null,
    name: 'Prism Shot 01',
    startSec: 2,
    durationSec: 5,
    inSec: 0,
    outSec: 5,
    playbackRate: 1,
    volume: 1,
    muted: false,
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      anchorX: 0.5,
      anchorY: 0.5,
      opacity: 1,
      crop: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    keyframes: [],
    ...overrides,
  };
}

describe('M5 Model-Agnostic Generation Adapter, References & Shot Card UI', () => {
  it('omits %, ETA, progress bar, live thumbnail, and Cancel when fake adapter capabilities are all false', () => {
    const clip = makeClip({
      id: 'clip_restricted',
      name: 'Prism Test Box',
      generation: {
        id: 'gen_restricted',
        status: 'running',
        engineId: 'synth-prism-v0',
        recipe: 'rec_draft',
        progress: 64,
        eta: 95,
        nodeId: 'node_west',
        nodeName: 'Studio Node A',
        gpuLabel: 'Accelerator 24GB',
        thumbPath: 'data:image/png;base64,iVBORw0KGgo=',
        prompt: 'Architectural glass atrium at dusk',
        refs: [],
      },
    });

    const restricted = buildGenerationBoxDisplay(
      clip,
      [FAKE_RESTRICTED_ADAPTER],
      CONFIGURED_NODES,
    );
    expect(restricted).not.toBeNull();
    expect(restricted!.statusWord).toBe('Generating');
    expect(restricted!.statusWord).not.toContain('%');
    expect(restricted!.progressPct).toBeNull();
    expect(restricted!.showProgressBar).toBe(false);
    expect(restricted!.etaLabel).toBeNull();
    expect(restricted!.line3).toContain('Synthetic Prism Renderer');
    expect(restricted!.line3).toContain('Studio Node A');
    expect(restricted!.line3).not.toContain('95');
    expect(restricted!.line3).not.toContain('~');
    expect(restricted!.canShowLiveThumb).toBe(false);
    expect(restricted!.canCancel).toBe(false);
    expect(restricted!.previewCenteredLabel).toBe('Generating · Synthetic Prism Renderer');
    expect(restricted!.previewCenteredLabel).not.toContain('%');

    // Contrast against full-capability adapter
    const fullClip = makeClip({
      id: 'clip_full',
      generation: {
        ...clip.generation!,
        id: 'gen_full',
        engineId: 'synth-flow-v1',
        progress: 42,
        eta: 45,
      },
    });
    const full = buildGenerationBoxDisplay(
      fullClip,
      [FULL_CAPABILITY_ADAPTER],
      CONFIGURED_NODES,
    );
    expect(full!.statusWord).toBe('Generating 42%');
    expect(full!.showProgressBar).toBe(true);
    expect(full!.etaLabel).toBe('~45s');
    expect(full!.line3).toContain('~45s');
    expect(full!.canShowLiveThumb).toBe(true);
    expect(full!.canCancel).toBe(true);
    expect(full!.previewCenteredLabel).toBe('Generating · 42% · Synthetic Flow Engine');
  });

  it('renders unusual adapter input slots, custom prompt blocks, integer/unit params, and "· changed" recipe diffs', () => {
    const refs: ClipRef[] = [
      {
        id: 'ref_orig',
        role: 'original_reference',
        label: 'Hero plate',
        path: 'sources/hero-plate.png',
        pinned: true,
        sha256: 'hash_pinned_abc',
      },
      {
        id: 'ref_voxel',
        role: 'voxel_guide',
        label: 'Atrium voxels',
        path: 'sources/voxels.mp4',
      },
      {
        id: 'ref_kf96',
        role: 'keyframe',
        label: 'Anchor 096',
        path: 'sources/kf-f096.png',
        keyframeIndex: 96,
        sourceSequenceFrame: 97,
        sobelFrameIndex: 96,
      },
      {
        id: 'ref_cam',
        role: 'camera',
        label: 'Dolly arc',
        path: 'sources/camera/dolly.camera.json',
        cameraMeta: {
          frameCount: 120,
          fps: 24,
          fovMin: 35,
          fovMax: 42,
          points: [
            { x: -2, z: 4, fov: 35 },
            { x: 0, z: 2, fov: 38 },
            { x: 2, z: 3, fov: 42 },
          ],
        },
      },
    ];

    const clip = makeClip({
      id: 'clip_prism_done',
      name: 'Atrium Shot',
      refs,
      takes: [
        {
          id: 'take_1',
          originalRefHash: 'hash_drifted_xyz',
        },
      ],
      activeTakeId: 'take_1',
      createdBy: { kind: 'agent', name: 'Scene Builder', task: 'TASK-104' },
      generation: {
        id: 'gen_prism_1',
        status: 'done',
        engineId: 'synth-prism-v0',
        recipe: 'rec_draft',
        progress: 100,
        taskRef: 'TASK-104',
        promptBlocks: {
          subject_brief: 'Clean brutalist glass pavilion reflecting dawn light.',
          lighting_notes: 'Cool rim key from north clerestory, soft bounce.',
          exclude_list: 'No chromatic aberration, no lens flare.',
        },
        recipeJson: {
          sample_steps: 40, // differs from recipe default 24 -> changed
          shutter_angle: 180, // matches recipe default 180
          motion_curve: 'snappy', // differs from recipe default 'smooth' -> changed
          temporal_lock: true, // matches recipe default true
        },
        refs,
      },
    });

    const lintIssues = [
      {
        code: 'sobel_frame_off_by_one',
        severity: 'error' as const,
        message: 'Off by one Sobel frame',
        clipId: clip.id,
        details: { refId: 'ref_kf96' },
      },
    ];

    const promptBlocks = resolveGenerationPromptBlocks(
      clip.generation,
      FAKE_RESTRICTED_ADAPTER,
    );
    expect(promptBlocks.map((b) => b.label)).toEqual([
      'Subject direction',
      'Lighting script',
      'Avoidance rules',
    ]);

    const params = resolveGenerationParameters(clip.generation, FAKE_RESTRICTED_ADAPTER);
    const byId = Object.fromEntries(params.map((p) => [p.id, p]));
    expect(byId.sample_steps.formattedValue).toBe('40 steps');
    expect(byId.sample_steps.changed).toBe(true);
    expect(byId.shutter_angle.formattedValue).toBe('180 deg');
    expect(byId.shutter_angle.changed).toBe(false);
    expect(byId.motion_curve.formattedValue).toBe('snappy');
    expect(byId.motion_curve.changed).toBe(true);
    expect(byId.temporal_lock.formattedValue).toBe('Yes');
    expect(byId.temporal_lock.changed).toBe(false);

    // Render AdapterReferencesSection (strictly read-only)
    const refsHtml = renderToStaticMarkup(
      React.createElement(AdapterReferencesSection, {
        projectSlug: 'demo',
        clip,
        refs,
        adapter: FAKE_RESTRICTED_ADAPTER,
        frameIndexing: { sequenceIndexBase: 1, keyframeIndexBase: 0 },
        lintIssues,
      }),
    );

    expect(refsHtml).toContain('Original reference · pinned');
    expect(refsHtml).toContain('Volumetric voxel guide');
    expect(refsHtml).toContain('Control keyframe');
    expect(refsHtml).toContain('kf-f096 -&gt; seq/0097.png');
    expect(refsHtml).toContain('Keyframe kf-f096 doesn&#x27;t match its source frame (f096 = seq/0097.png).');
    expect(refsHtml).toContain('Original reference hash changed');
    expect(refsHtml).toContain('120 frames · FOV 35–42°');
    // Strictly read-only: NO Add reference button and NO Export camera button
    expect(refsHtml).not.toContain('Add reference');
    expect(refsHtml).not.toContain('Export camera');

    // Render RefPreviewPopover for camera path SVG polyline
    const resolvedRefs = resolveClipReferences({
      projectSlug: 'demo',
      clip,
      refs,
      adapter: FAKE_RESTRICTED_ADAPTER,
      frameIndexing: { sequenceIndexBase: 1, keyframeIndexBase: 0 },
      lintIssues,
    });
    const camItem = resolvedRefs.find((r) => r.kind === 'camera')!;
    const camHtml = renderToStaticMarkup(
      React.createElement(RefPreviewPopover, {
        item: camItem,
        onClose: () => {},
      }),
    );
    expect(camHtml).toContain('<polyline');
    expect(camHtml).toContain('Top view (X/Z)');
    expect(camHtml).toContain('120 frames · FOV 35–42°');

    // Render AdapterGenerationSection
    const genHtml = renderToStaticMarkup(
      React.createElement(AdapterGenerationSection, {
        clip,
        generation: clip.generation!,
        adapter: FAKE_RESTRICTED_ADAPTER,
        renderNodes: CONFIGURED_NODES,
        refs,
        actor: clip.createdBy,
        onRegenerate: () => {},
      }),
    );
    expect(genHtml).toContain('Subject direction');
    expect(genHtml).toContain('Lighting script');
    expect(genHtml).toContain('Avoidance rules');
    expect(genHtml).toContain('40 steps');
    expect(genHtml).toContain('180 deg');
    expect(genHtml).toContain('· changed');
    expect(genHtml).toContain('Copy settings');
    expect(genHtml).toContain('Regenerate');
    expect(genHtml).toContain('From TASK-104 · Scene Builder');
  });

  it('renders Queue Popover grouped by configured render nodes, stale version warning, Waiting for node, and Shot Card user-defined gates', () => {
    const project = createEmptyProjectState({ slug: 'queue-test', title: 'Queue Test' });
    project.timeline.clips = [
      makeClip({
        id: 'clip_q1',
        name: 'Running Shot',
        generation: {
          id: 'gen_q1',
          status: 'running',
          engineId: 'synth-prism-v0',
          recipe: 'rec_draft',
          progress: 55,
          eta: 70,
          nodeId: 'node_west',
          nodeName: 'Studio Node A',
          version: 1,
          newestPassedVersion: 2,
          refs: [],
        },
      }),
      makeClip({
        id: 'clip_q2',
        name: 'Waiting Shot',
        startSec: 8,
        generation: {
          id: 'gen_q2',
          status: 'waiting_for_node',
          engineId: 'synth-flow-v1',
          recipe: 'hero',
          progress: 0,
          nodeId: 'node_east',
          nodeName: 'Studio Node B',
          refs: [],
        },
      }),
    ];
    project.generationQueue = ['clip_q1', 'clip_q2'];

    const groups = buildGenerationQueueGroups(
      project,
      [FAKE_RESTRICTED_ADAPTER, FULL_CAPABILITY_ADAPTER],
      CONFIGURED_NODES,
    );
    expect(groups.map((g) => g.nodeName)).toEqual(['Studio Node A', 'Studio Node B']);

    const queueHtml = renderToStaticMarkup(
      React.createElement(GenerationQueuePopover, {
        project,
        engines: [FAKE_RESTRICTED_ADAPTER, FULL_CAPABILITY_ADAPTER],
        renderNodes: CONFIGURED_NODES,
        onSelectClip: () => {},
        defaultOpen: true,
      }),
    );
    expect(queueHtml).toContain('1 generating · 1 waiting');
    expect(queueHtml).toContain('Studio Node A');
    expect(queueHtml).toContain('Accelerator 24GB');
    expect(queueHtml).toContain('Studio Node B');
    expect(queueHtml).toContain('Waiting for Studio Node B');
    expect(queueHtml).toContain('Stale version v1 (v2 passed)');
    // Restricted adapter item must NOT leak % or ETA or progress bar
    expect(queueHtml).not.toContain('55%');
    expect(queueHtml).not.toContain('~1m 10s');
    expect(queueHtml).not.toContain('role="progressbar"');

    // Shot Card with user-defined gate names
    const shotDisplay = resolveShotCardDisplay(
      {
        stage: 'Lighting',
        taskKey: 'SHOT-07',
        verdict: 'Pass',
        summary: 'Rim highlights match reference plate across full dolly arc.',
        gateVerdicts: {
          continuity_check: 'Pass',
          framing_gate: 'Needs review',
        },
      },
      null,
      [
        {
          id: 'continuity_check',
          name: 'Continuity check',
          stage: 'Lighting',
          verdictWords: ['Pass', 'Fail'],
          blocks: 'export',
        },
      ],
    );
    expect(shotDisplay).not.toBeNull();
    expect(shotDisplay!.barSecondLine).toBe('Lighting · SHOT-07 · Pass');
    const shotHtml = renderToStaticMarkup(
      React.createElement(ShotCardInspectorSection, { shotDisplay: shotDisplay! }),
    );
    expect(shotHtml).toContain('Continuity check');
    expect(shotHtml).toContain('Framing gate');
    expect(shotHtml).toContain('Needs review');
    expect(shotHtml).toContain('SHOT-07');
  });
});
