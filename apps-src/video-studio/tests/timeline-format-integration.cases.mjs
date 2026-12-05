import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../server/index.mjs';
import {
  parseTimelineFormat,
  planTimelineFormatApply,
  printTimelineFormat,
  showElement,
} from '../server/timeline-format.mjs';
import { runCli } from '../src/cli/vs-cli.mjs';

describe('Timeline Format (@tf 1) HTTP Endpoints & vs CLI End-to-End', () => {
  let tempRoot;
  let srv;
  let contextFile;

  async function invokeCli(args, { stdinText, extraEnv = {} } = {}) {
    let out = '';
    let err = '';
    const code = await runCli(args, {
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      stdinText,
      env: {
        ...process.env,
        DOMIOS_APP_URL: srv.origin,
        VIDEO_STUDIO_WORKSPACE_DIR: tempRoot,
        VIDEO_STUDIO_CONTEXT_FILE: contextFile,
        ...extraEnv,
      },
    });
    return { code, stdout: out, stderr: err };
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-tf-test-'));
    contextFile = path.join(tempRoot, '.vs-context.json');
    srv = await startServer({ workspaceDir: tempRoot, port: 0, host: '127.0.0.1' });

    // Create project and seed shot slots
    const createRes = await invokeCli(['projects', 'new', 'tf-demo', '--title', 'TF Demo', '--fps', '24', '--aspect', '9:16']);
    expect(createRes.code).toBe(0);
    await invokeCli(['projects', 'use', 'tf-demo']);

    // Import 3 shot slots via /slots/import
    const importResp = await fetch(`${srv.origin}/api/projects/tf-demo/slots/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        shots: [
          {
            shotId: 'S01',
            cutIndex: 0,
            srcInFrame: 0,
            srcOutFrame: 96,
            gridFrames: 96,
            prompt: 'Opening shot',
            ownerNote: 'Keep silhouette clean',
            guidePasses: [{ kind: 'clay', label: 'Clay', path: 'guides/s01.mp4' }],
            refs: [
              { role: 'original_reference', category: 'canon', label: 'Orig', path: 'refs/hero.png', pinned: true },
              { role: 'world', category: 'canon', label: 'World', path: 'refs/street.png' },
            ],
            gateVerdicts: { guide: 'pass', keys: 'pending' },
            status: 'keys_ok',
          },
          {
            shotId: 'S02',
            cutIndex: 0,
            srcInFrame: 96,
            srcOutFrame: 240,
            gridFrames: 144,
            prompt: 'Second shot',
            guidePasses: [{ kind: 'clay', label: 'Clay', path: 'guides/s02.mp4' }],
            gateVerdicts: { guide: 'pass' },
            status: 'ready',
          },
        ],
      }),
    });
    expect(importResp.status).toBe(200);
  });

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('supports vs timeline --help, vs timeline, vs timeline show, no-op round trip, reorder preserving slot data, and owner.note 403 refusal', async () => {
    // 1. Per-command help
    const helpRes = await invokeCli(['timeline', '--help']);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('vs timeline [show <id> | apply <file|->]');
    expect(helpRes.stdout).toContain('--allow-outside');

    // 2. Read TF
    const readRes = await invokeCli(['timeline']);
    expect(readRes.code).toBe(0);
    expect(readRes.stdout).toContain('@tf 1');
    expect(readRes.stdout).toContain('[S01 clay 4.0s 1.0x!]');
    expect(readRes.stdout).toContain('[S02 clay 6.0s 1.0x!]');

    // 3. Exact no-op apply via stdin (`-`)
    const beforeProj = await (await fetch(`${srv.origin}/api/projects/tf-demo`)).json();
    const noOpRes = await invokeCli(['timeline', 'apply', '-', '--json'], { stdinText: readRes.stdout });
    expect(noOpRes.code).toBe(0);
    const noOpJson = JSON.parse(noOpRes.stdout);
    expect(noOpJson.ok).toBe(true);
    expect(noOpJson.noOp).toBe(true);
    expect(noOpJson.ops).toEqual([]);
    expect(noOpJson.revision).toBe(beforeProj.metadata.revision);

    // 4. `vs timeline show S01` prints owner.note & pinned ref
    const showRes = await invokeCli(['timeline', 'show', 'S01']);
    expect(showRes.code).toBe(0);
    expect(showRes.stdout).toContain('owner.note: Keep silhouette clean');
    expect(showRes.stdout).toContain('ref.original_reference: refs/hero.png [pinned]');

    // 5. Agent editing owner.note -> HTTP 403 owner_field / readonly_field, project untouched!
    const badOwnerNoteTf = showRes.stdout.replace(
      'owner.note: Keep silhouette clean',
      'owner.note: Modified by agent',
    );
    const httpRefused = await fetch(`${srv.origin}/api/projects/tf-demo/timeline/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tf: badOwnerNoteTf, actor: { kind: 'agent' } }),
    });
    expect(httpRefused.status).toBe(403);
    const httpBody = await httpRefused.json();
    expect(httpBody).toMatchObject({
      ok: false,
      code: 'owner_field',
      rule: 'readonly_field',
    });

    const cliRefused = await invokeCli(['timeline', 'apply', '-'], { stdinText: badOwnerNoteTf });
    expect(cliRefused.code).toBe(1);
    expect(cliRefused.stderr).toContain('readonly_field');
    expect(cliRefused.stderr).toContain('owner_field');

    const afterRefusalProj = await (await fetch(`${srv.origin}/api/projects/tf-demo`)).json();
    expect(afterRefusalProj.metadata.revision).toBe(beforeProj.metadata.revision);
    expect(afterRefusalProj.timeline.clips.find((c) => c.slot?.shotId === 'S01').slot.ownerNote).toBe(
      'Keep silhouette clean',
    );

    // 6. Reorder S01 and S02 with --dry-run first (zero mutation), then apply atomically
    const reorderedTf = readRes.stdout.replace(
      '[S01 clay 4.0s 1.0x!][S02 clay 6.0s 1.0x!]',
      '[S02 clay 6.0s 1.0x!][S01 clay 4.0s 1.0x!]',
    );
    const dryRes = await invokeCli(
      ['timeline', 'apply', '-', '--dry-run', '--expect-rev', String(beforeProj.metadata.revision), '--json'],
      { stdinText: reorderedTf },
    );
    expect(dryRes.code).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.ops.length).toBe(2);
    expect(dryJson.revision).toBe(beforeProj.metadata.revision);

    // Commit reorder
    const applyRes = await invokeCli(
      ['timeline', 'apply', '-', '--expect-rev', String(beforeProj.metadata.revision)],
      { stdinText: reorderedTf },
    );
    expect(applyRes.code).toBe(0);
    expect(applyRes.stdout).toContain('Applied 2 op(s)');
    expect(applyRes.stdout).toContain('[S02 clay 6.0s 1.0x!][S01 clay 4.0s 1.0x!]');

    // Verify refs, prompt, gates, and ownerNote traveled 100% intact with S01!
    const afterReorderProj = await (await fetch(`${srv.origin}/api/projects/tf-demo`)).json();
    const s01After = afterReorderProj.timeline.clips.find((c) => c.slot?.shotId === 'S01');
    const s02After = afterReorderProj.timeline.clips.find((c) => c.slot?.shotId === 'S02');
    expect(s02After.startSec).toBe(0);
    expect(s01After.startSec).toBe(6);
    expect(s01After.slot.prompt).toBe('Opening shot');
    expect(s01After.slot.ownerNote).toBe('Keep silhouette clean');
    expect(s01After.slot.gateVerdicts).toEqual({ guide: 'pass', keys: 'pending' });
    expect(s01After.slot.refs.some((r) => r.role === 'world' && r.path === 'refs/street.png')).toBe(true);

    // 7. `vs clip move` and `vs clip swap` append affected TF lane row(s) in human output!
    const swapRes = await invokeCli(['clip', 'swap', s01After.id, s02After.id]);
    expect(swapRes.code).toBe(0);
    expect(swapRes.stdout).toContain('Swapped clips');
    expect(swapRes.stdout).toContain('V1 video');
    expect(swapRes.stdout).toContain('[S01 clay 4.0s 1.0x!]');

    const moveRes = await invokeCli(['clip', 'move', s02After.id, '--start', '5', '--no-snap']);
    expect(moveRes.code).toBe(0);
    expect(moveRes.stdout).toContain('Moved clip');
    expect(moveRes.stdout).toContain('V1 video');
    expect(moveRes.stdout).toContain('-1.0-');
  });
});

// ============================================================================
// 6. Layer Compositing Extension (@tf 1): xf.*, mask.<n>.*, key.<prop>,
//    Preset Expansion, Provenance Comments, Windowed Apply & 5 Refusal Codes
// ============================================================================

function makeCompositingProject() {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    schemaVersion: 'video-studio.project/1',
    metadata: {
      slug: 'comp-demo',
      title: 'Compositing Demo',
      description: '',
      revision: 5,
      fps: 24,
      canvas: { width: 1080, height: 1920, aspectRatio: '9:16', backgroundColor: '#0b0f17' },
      durationSec: 12,
      theme: 'dark',
      containerTags: { title: '', creator: 'Domios Studio', year: '2026', copyright: '' },
      createdAt: now,
      updatedAt: now,
    },
    mediaBin: [],
    timeline: {
      snapEnabled: true,
      snapThresholdPx: 8,
      snapThresholdSec: 0.15,
      rippleEnabled: false,
      zoomPxPerSec: 80,
      tracks: [
        { id: 'trk_v2', kind: 'video', name: 'Upper Video', order: 0, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_v1', kind: 'video', name: 'Base Video', order: 1, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
      ],
      clips: [
        {
          id: 'final_01',
          trackId: 'trk_v2',
          mediaId: null,
          name: 'Final 01',
          startSec: 0,
          durationSec: 4,
          inSec: 0,
          outSec: 4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          compositingPresetProvenance: 'reveal-diagonal',
          transform: {
            position: { x: 0.5, y: 0.5 },
            scale: { x: 1, y: 1 },
            rotation: 12,
            anchor: { x: 0.5, y: 0.5 },
            crop: { top: 0, right: 0, bottom: 0, left: 0 },
            opacity: 0.9,
            blendMode: 'screen',
          },
          masks: [
            {
              id: 'm_wipe',
              shape: 'linear_wipe',
              angle: 45,
              progress: 0,
              feather: 14,
              invert: false,
              expansion: 0,
              mode: 'add',
            },
            {
              id: 'm_poly',
              shape: 'polygon',
              points: [
                { x: 0.1, y: 0.1 },
                { x: 0.9, y: 0.1 },
                { x: 0.5, y: 0.9 },
              ],
              feather: 6,
              invert: true,
              expansion: 4,
              mode: 'intersect',
            },
          ],
          compositingKeyframes: [
            { id: 'k1', property: 'mask.0.progress', timeSec: 0, value: 0, easing: 'inout' },
            { id: 'k2', property: 'mask.0.progress', timeSec: 1.5, value: 1, easing: 'linear' },
            { id: 'k3', property: 'xf.opacity', timeSec: 0, beatRef: '@bar1', value: 0.2, easing: 'bezier', bezier: [0.2, 0, 0, 1] },
            { id: 'k4', property: 'xf.opacity', timeSec: 2.0, beatRef: '@bar2', value: 1, easing: 'bezier', bezier: [0.2, 0, 0, 1] },
          ],
        },
        {
          id: 'split_top',
          trackId: 'trk_v2',
          mediaId: null,
          name: 'Split Top',
          startSec: 4,
          durationSec: 4,
          inSec: 0,
          outSec: 4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          transform: {
            position: { x: 0.5, y: 0.25 },
            scale: { x: 1, y: 0.5 },
            rotation: 0,
            anchor: { x: 0.5, y: 0.5 },
            crop: { top: 0.1, right: 0, bottom: 0.1, left: 0 },
            opacity: 1,
            blendMode: 'normal',
          },
          masks: [
            {
              id: 'm_rect',
              shape: 'rect',
              x: 0.5,
              y: 0.25,
              width: 0.8,
              height: 0.4,
              rotation: 5,
              feather: 8,
              invert: false,
              expansion: 0,
              mode: 'add',
            },
          ],
          compositingKeyframes: [],
        },
        {
          id: 'outside_clip',
          trackId: 'trk_v2',
          mediaId: null,
          name: 'Outside Clip',
          startSec: 8,
          durationSec: 4,
          inSec: 0,
          outSec: 4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          transform: {
            position: { x: 0.75, y: 0.75 },
            scale: { x: 0.4, y: 0.4 },
            rotation: -15,
            anchor: { x: 0.5, y: 0.5 },
            crop: { top: 0, right: 0, bottom: 0, left: 0 },
            opacity: 0.8,
            blendMode: 'multiply',
          },
          masks: [
            {
              id: 'm_rad',
              shape: 'radial_wipe',
              centerX: 0.5,
              centerY: 0.5,
              startAngle: 90,
              progress: 0.5,
              feather: 10,
              invert: false,
              expansion: 0,
              mode: 'subtract',
            },
          ],
          compositingKeyframes: [
            { id: 'ko1', property: 'xf.rot', timeSec: 0, value: -15, easing: 'ease' },
            { id: 'ko2', property: 'xf.rot', timeSec: 2, value: 15, easing: 'linear' },
          ],
        },
        {
          id: 'clay_01',
          trackId: 'trk_v1',
          mediaId: null,
          name: 'Clay 01',
          startSec: 0,
          durationSec: 4,
          inSec: 0,
          outSec: 4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
        },
      ],
      effectRegions: [],
    },
    captions: { activeTrackId: null, tracks: [] },
    beatGrid: { bpm: 120, fps: 24, beatsPerBar: 4, offsetSec: 0, beats: [] },
    musicLock: null,
    comments: [],
    markers: [],
    changeLog: [],
    ownerCutTimestamps: {},
  };
}

describe('Timeline Format (@tf 1) Compositing Extension (xf.*, mask.<n>.*, key.<prop>)', () => {
  it('prints & parses xf.*, mask.<n>.* (linear_wipe, rect, polygon, bezier, radial_wipe), key.<prop> with easing & @bar/@beat, [curves] in cut detail, and guarantees 0-op round trip', () => {
    const project = makeCompositingProject();

    // 1. Cut detail emits [curves] flag on lane containing compositingKeyframes
    const cutPrinted = printTimelineFormat(project, { detail: 'cut' });
    expect(cutPrinted.text).toContain('[curves]');
    const cutNoOp = planTimelineFormatApply(project, cutPrinted.text, { actor: { kind: 'agent' } });
    expect(cutNoOp.ok, JSON.stringify(cutNoOp.refusals)).toBe(true);
    expect(cutNoOp.ops).toEqual([]);

    // 2. Full detail prints explicit xf.*, mask.<n>.*, key.<prop> lines and ONLY read-only `# preset:` comment
    const fullPrinted = printTimelineFormat(project, { detail: 'full', maxLines: 0, maxChars: 0 });
    expect(fullPrinted.text).toContain('    # preset: reveal-diagonal');
    expect(fullPrinted.text).not.toContain('fx.preset:');
    expect(fullPrinted.text).not.toContain('xf.preset:');
    expect(fullPrinted.text).toContain('    xf.rot: 12deg');
    expect(fullPrinted.text).toContain('    xf.opacity: 0.9');
    expect(fullPrinted.text).toContain('    xf.blend: screen');
    expect(fullPrinted.text).toContain('    mask.0.shape: linear_wipe');
    expect(fullPrinted.text).toContain('    mask.0.angle: 45deg');
    expect(fullPrinted.text).toContain('    mask.0.progress: 0');
    expect(fullPrinted.text).toContain('    mask.0.feather: 14px');
    expect(fullPrinted.text).toContain('    mask.0.mode: add');
    expect(fullPrinted.text).toContain('    mask.1.shape: polygon');
    expect(fullPrinted.text).toContain('    mask.1.points: 0.1,0.1;0.9,0.1;0.5,0.9');
    expect(fullPrinted.text).toContain('    mask.1.invert: true');
    expect(fullPrinted.text).toContain('    mask.1.expansion: 4px');
    expect(fullPrinted.text).toContain('    mask.1.mode: intersect');
    expect(fullPrinted.text).toContain('    key.mask.0.progress: 0.0s=0 1.5s=1 ease=inout');
    expect(fullPrinted.text).toContain('    key.xf.opacity: @bar1=0.2 @bar2=1 ease=bezier(0.2,0,0,1)');
    expect(fullPrinted.text).toContain('    mask.0.shape: rect');
    expect(fullPrinted.text).toContain('    mask.0.rotation: 5deg');
    expect(fullPrinted.text).toContain('    mask.0.shape: radial_wipe');
    expect(fullPrinted.text).toContain('    mask.0.center: 0.5,0.5');
    expect(fullPrinted.text).toContain('    mask.0.start_angle: 90deg');

    // Parse cleanly & guarantee 0-op round trip!
    const parsed = parseTimelineFormat(fullPrinted.text);
    expect(parsed.ok, JSON.stringify(parsed.errors)).toBe(true);
    const fullNoOp = planTimelineFormatApply(project, fullPrinted.text, { actor: { kind: 'agent' } });
    expect(fullNoOp.ok, JSON.stringify(fullNoOp.refusals)).toBe(true);
    expect(fullNoOp.ops).toEqual([]);

    // 3. --fields xf,mask,key & --fields compositing & showElement also guarantee 0-op round trip!
    for (const fields of ['xf,mask,key', 'compositing', 'xf']) {
      const filtered = printTimelineFormat(project, { detail: 'full', fields, maxLines: 0, maxChars: 0 });
      expect(filtered.text).toContain('xf.blend: screen');
      if (fields !== 'xf') {
        expect(filtered.text).toContain('mask.0.shape: linear_wipe');
        expect(filtered.text).toContain('key.mask.0.progress:');
      }
      const noOp = planTimelineFormatApply(project, filtered.text, { actor: { kind: 'agent' } });
      expect(noOp.ok, JSON.stringify(noOp.refusals)).toBe(true);
      expect(noOp.ops).toEqual([]);
    }

    const shown = showElement(project, 'final_01');
    expect(shown.text).toContain('mask.0.shape: linear_wipe');
    expect(shown.text).toContain('    # preset: reveal-diagonal');
    const showNoOp = planTimelineFormatApply(project, shown.text, { actor: { kind: 'agent' } });
    expect(showNoOp.ok, JSON.stringify(showNoOp.refusals)).toBe(true);
    expect(showNoOp.ops).toEqual([]);

    // 4. Parse frame times (36f) & @beatN times & bezier mask points cleanly
    const frameAndBeatTf = [
      '@tf 1',
      '@project comp-demo rev 5 fps 24 aspect 9:16',
      'V2 video : |[clay_01 4.0s]|',
      '  clay_01:',
      '    xf.pos: 0.4,0.6',
      '    xf.scale: 0.8,0.8',
      '    xf.rot: -10deg',
      '    xf.anchor: 0.25,0.75',
      '    xf.crop: 0.05,0.05,0.05,0.05',
      '    xf.opacity: 0.75',
      '    xf.blend: overlay',
      '    mask.0.shape: bezier',
      '    mask.0.points: 0.5,0.2,0.35,0.2,0.65,0.2;0.8,0.5,0.8,0.35,0.8,0.65;0.5,0.8,0.65,0.8,0.35,0.8',
      '    mask.0.feather: 10px',
      '    mask.0.mode: add',
      '    key.xf.scale.x: 0.0s=0.8 36f=1.2 ease=ease',
      '    key.xf.opacity: @beat1=0 @beat3=1 ease=linear',
    ].join('\n');
    const planFB = planTimelineFormatApply(project, frameAndBeatTf, { actor: { kind: 'agent' } });
    expect(planFB.ok, JSON.stringify(planFB.refusals)).toBe(true);
    expect(planFB.ops.some((o) => o.op === 'set_clip_transform' && o.clipId === 'clay_01' && o.transform.blendMode === 'overlay')).toBe(true);
    expect(planFB.ops.some((o) => o.op === 'add_clip_mask' && o.clipId === 'clay_01' && o.mask.shape === 'bezier' && o.mask.points.length === 3)).toBe(true);
    // 36f at 24fps = 1.5s
    expect(planFB.ops.some((o) => o.op === 'set_clip_keyframe' && o.property === 'xf.scale.x' && o.timeSec === 1.5 && o.value === 1.2 && o.easing === 'ease')).toBe(true);
    expect(planFB.ops.some((o) => o.op === 'set_clip_keyframe' && o.property === 'xf.opacity' && o.time === '@beat3' && o.value === 1)).toBe(true);
  });

  it('windowed apply modifies xf.*/mask.0.*/key.mask.0.progress on one clip while leaving outside clips 100% untouched', () => {
    const project = makeCompositingProject();
    const winPrinted = printTimelineFormat(project, {
      detail: 'full',
      range: '0:00..0:04',
      maxLines: 0,
      maxChars: 0,
    });
    expect(winPrinted.text).toContain('# window 0:00..0:04');
    expect(winPrinted.text).toContain('final_01:');
    expect(winPrinted.text).not.toContain('outside_clip');

    // Edit xf.opacity, mask.0.feather, and key.mask.0.progress on final_01 only
    const edited = winPrinted.text
      .replace('xf.opacity: 0.9', 'xf.opacity: 0.65')
      .replace('mask.0.feather: 14px', 'mask.0.feather: 22px')
      .replace(
        'key.mask.0.progress: 0.0s=0 1.5s=1 ease=inout',
        'key.mask.0.progress: 0.0s=0 @beat4=1 ease=bezier(0.2,0,0,1)',
      );

    const plan = planTimelineFormatApply(project, edited, { actor: { kind: 'agent' } });
    expect(plan.ok, JSON.stringify(plan.refusals)).toBe(true);
    expect(plan.ops.length).toBeGreaterThan(0);
    // Every single op MUST target final_01 only — outside_clip and split_top are 100% untouched!
    for (const op of plan.ops) {
      expect(op.clipId).toBe('final_01');
    }
    expect(plan.ops.some((o) => o.op === 'set_clip_transform' && o.transform.opacity === 0.65)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'update_clip_mask' && o.index === 0 && o.patch.feather === 22)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_clip_keyframe' && o.property === 'mask.0.progress' && o.time === '@beat4' && o.easing === 'bezier')).toBe(true);
  });

  it('expands FX compositing presets into plain xf/mask/key ops (never opaque preset values)', () => {
    const project = makeCompositingProject();
    const fxPresetTf = [
      '@tf 1',
      '@project comp-demo rev 5 fps 24 aspect 9:16',
      'FX : reveal-diagonal(clay_01 angle=30 feather=16 beats=3 ease=inout)',
      'FX : split-2up(split_top,clay_01 direction=tb)',
      'FX : pip(outside_clip corner=tl scale=0.28)',
    ].join('\n');

    const plan = planTimelineFormatApply(project, fxPresetTf, { actor: { kind: 'agent' } });
    expect(plan.ok, JSON.stringify(plan.refusals)).toBe(true);
    // Must emit ONLY plain compositing ops — NEVER apply_compositing_preset or add_effect_region!
    expect(plan.ops.every((o) => o.op !== 'add_effect_region' && o.op !== 'apply_compositing_preset')).toBe(true);
    expect(plan.ops.some((o) => o.op === 'add_clip_mask' && o.clipId === 'clay_01' && o.mask.shape === 'linear_wipe' && o.mask.angle === 30 && o.mask.feather === 16)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_clip_keyframe' && o.clipId === 'clay_01' && o.property === 'mask.0.progress' && o.timeSec === 1.5 && o.value === 1)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_clip_transform' && o.clipId === 'split_top' && o.transform.position?.y === 0.25)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_clip_transform' && o.clipId === 'clay_01' && o.transform.position?.y === 0.75)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_clip_transform' && o.clipId === 'outside_clip' && o.transform.scale?.x === 0.28)).toBe(true);
  });

  it('enforces all 5 exact compositing refusal codes (HTTP 400, line/col/elementId/rule, 0 ops)', () => {
    const project = makeCompositingProject();
    const cases = [
      {
        name: 'invalid_transform (opacity > 1)',
        line: '    xf.opacity: 1.4',
        rule: 'invalid_transform',
      },
      {
        name: 'invalid_transform (scale <= 0)',
        line: '    xf.scale: 0,1.0',
        rule: 'invalid_transform',
      },
      {
        name: 'invalid_transform (unknown blend)',
        line: '    xf.blend: hard_burn',
        rule: 'invalid_transform',
      },
      {
        name: 'invalid_transform (malformed crop)',
        line: '    xf.crop: 0.6,0,0.6,0',
        rule: 'invalid_transform',
      },
      {
        name: 'invalid_mask_shape (unknown shape)',
        line: '    mask.0.shape: star',
        rule: 'invalid_mask_shape',
      },
      {
        name: 'invalid_mask_shape (malformed points)',
        line: '    mask.0.points: 0.1,0.1;0.9,0.9',
        rule: 'invalid_mask_shape',
      },
      {
        name: 'invalid_mask_mode (unknown mode)',
        line: '    mask.0.mode: xor',
        rule: 'invalid_mask_mode',
      },
      {
        name: 'invalid_easing (unknown easing)',
        line: '    key.xf.opacity: 0.0s=0 1.0s=1 ease=bounce',
        rule: 'invalid_easing',
      },
      {
        name: 'invalid_easing (bare bezier without tuple)',
        line: '    key.xf.opacity: 0.0s=0 1.0s=1 ease=bezier',
        rule: 'invalid_easing',
      },
      {
        name: 'unknown_key_prop (non-animatable xf.skew)',
        line: '    key.xf.skew: 0.0s=0 1.0s=1 ease=linear',
        rule: 'unknown_key_prop',
      },
    ];

    for (const tc of cases) {
      const tf = [
        '@tf 1',
        '@project comp-demo rev 5 fps 24 aspect 9:16',
        'V1 video : |[final_01 4.0s]|',
        '  final_01:',
        tc.line,
      ].join('\n');

      // 1. Parser catches it with exact line=5, column=5, elementId='final_01', rule, status=400
      const parsed = parseTimelineFormat(tf);
      expect(parsed.ok, `parse case "${tc.name}" should fail`).toBe(false);
      expect(parsed.errors[0]).toMatchObject({
        line: 5,
        column: 5,
        elementId: 'final_01',
        rule: tc.rule,
        status: 400,
      });

      // 2. planTimelineFormatApply aborts atomically with 0 ops
      const plan = planTimelineFormatApply(project, tf, { actor: { kind: 'agent' } });
      expect(plan.ok, `plan case "${tc.name}" should fail`).toBe(false);
      expect(plan.ops).toEqual([]);
      expect(plan.refusals[0]).toMatchObject({
        line: 5,
        column: 5,
        elementId: 'final_01',
        rule: tc.rule,
        status: 400,
      });
    }
  });
});

describe('Timeline Format (@tf 1) Compositing HTTP & CLI End-to-End (Preset Expansion, Dry-Run, 0-Op Round Trip & 5 HTTP 400 Refusals)', () => {
  let tempRoot;
  let srv;
  let contextFile;

  async function invokeCli(args, { stdinText } = {}) {
    let out = '';
    let err = '';
    const code = await runCli(args, {
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      stdinText,
      env: {
        ...process.env,
        DOMIOS_APP_URL: srv.origin,
        VIDEO_STUDIO_WORKSPACE_DIR: tempRoot,
        VIDEO_STUDIO_CONTEXT_FILE: contextFile,
      },
    });
    return { code, stdout: out, stderr: err };
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-tf-comp-e2e-'));
    contextFile = path.join(tempRoot, '.vs-context.json');
    srv = await startServer({ workspaceDir: tempRoot, port: 0, host: '127.0.0.1' });

    const createRes = await invokeCli(['projects', 'new', 'tf-comp', '--title', 'TF Comp', '--fps', '24', '--aspect', '9:16']);
    expect(createRes.code).toBe(0);
    await invokeCli(['projects', 'use', 'tf-comp']);

    // Seed beatGrid and 3 clips across V1 and V2
    const seedResp = await fetch(`${srv.origin}/api/projects/tf-comp/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent' },
        ops: [
          { op: 'set_beat_grid', bpm: 120, fps: 24, offsetSec: 0, beats: [] },
          { op: 'add_clip', id: 'c_base', trackId: 'trk_video_1', name: 'Base', startSec: 0, durationSec: 4 },
          { op: 'add_clip', id: 'c_top', trackId: 'trk_overlay_1', name: 'Top', startSec: 0, durationSec: 4 },
          { op: 'add_clip', id: 'c_later', trackId: 'trk_video_1', name: 'Later', startSec: 6, durationSec: 4 },
        ],
      }),
    });
    expect(seedResp.status).toBe(200);
  });

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('expands vs preset apply into plain xf/mask/key TF (never opaque preset), supports --dry-run afterTf, 0-op round trip, windowed apply, and all 5 HTTP 400 refusals with 0 mutation', async () => {
    // 1. Apply preset via CLI -> expands into plain mask + keyframes
    const presetRes = await invokeCli(['preset', 'apply', 'reveal-diagonal', 'c_top', '--angle', '45', '--feather', '14', '--beats', '3']);
    expect(presetRes.code).toBe(0);

    // 2. Print full TF -> plain mask.0.* and key.mask.0.progress, NEVER an opaque preset key/value!
    const fullTfRes = await invokeCli(['timeline', '--detail', 'full', '--max-lines', '0', '--max-chars', '0']);
    expect(fullTfRes.code).toBe(0);
    expect(fullTfRes.stdout).toContain('mask.0.shape: linear_wipe');
    expect(fullTfRes.stdout).toContain('mask.0.angle: 45deg');
    expect(fullTfRes.stdout).toContain('mask.0.feather: 14px');
    expect(fullTfRes.stdout).toContain('key.mask.0.progress: 0.0s=0 1.5s=1 ease=inout');
    expect(fullTfRes.stdout).not.toMatch(/^\s*(?:fx|xf)?\.?preset\s*:/m);

    // 3. Guaranteed 0-op round trip through CLI/HTTP!
    const projBeforeNoOp = await (await fetch(`${srv.origin}/api/projects/tf-comp`)).json();
    const noOpRes = await invokeCli(['timeline', 'apply', '-', '--json'], { stdinText: fullTfRes.stdout });
    expect(noOpRes.code).toBe(0);
    const noOpJson = JSON.parse(noOpRes.stdout);
    expect(noOpJson.ok).toBe(true);
    expect(noOpJson.noOp).toBe(true);
    expect(noOpJson.ops).toEqual([]);
    expect(noOpJson.revision).toBe(projBeforeNoOp.metadata.revision);

    // 4. --dry-run on FX preset expansion shows exact plain ops & simulated afterTf with plain xf.* lines (0 mutation!)
    const dryPresetTf = [
      '@tf 1',
      `@project tf-comp rev ${projBeforeNoOp.metadata.revision} fps 24 aspect 9:16`,
      'FX : split-2up(c_top,c_base direction=tb)',
    ].join('\n');
    const dryResp = await fetch(`${srv.origin}/api/projects/tf-comp/timeline/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tf: dryPresetTf, dryRun: true, actor: { kind: 'agent' } }),
    });
    expect(dryResp.status).toBe(200);
    const dryBody = await dryResp.json();
    expect(dryBody.ok).toBe(true);
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.ops.filter((o) => o.op === 'set_clip_transform')).toHaveLength(2);
    expect(dryBody.afterTf).toContain('xf.pos: 0.5,0.25');
    expect(dryBody.afterTf).toContain('xf.pos: 0.5,0.75');
    expect(dryBody.afterTf).not.toMatch(/^\s*(?:fx|xf)?\.?preset\s*:/m);
    const projAfterDry = await (await fetch(`${srv.origin}/api/projects/tf-comp`)).json();
    expect(projAfterDry.metadata.revision).toBe(projBeforeNoOp.metadata.revision);

    // 5. All 5 refusal codes via live HTTP POST /timeline/apply -> HTTP 400, exact line/col/elementId/rule, 0 mutation!
    const revNow = projAfterDry.metadata.revision;
    const refusalCases = [
      { rule: 'invalid_transform', line: '    xf.opacity: 1.5' },
      { rule: 'invalid_mask_shape', line: '    mask.0.shape: hexagon' },
      { rule: 'invalid_mask_mode', line: '    mask.0.mode: difference' },
      { rule: 'invalid_easing', line: '    key.xf.opacity: 0.0s=0 1.0s=1 ease=elastic' },
      { rule: 'unknown_key_prop', line: '    key.xf.skew: 0.0s=0 1.0s=1 ease=linear' },
    ];
    for (const tc of refusalCases) {
      const badTf = [
        '@tf 1',
        `@project tf-comp rev ${revNow} fps 24 aspect 9:16`,
        'V1 video : |[c_base 4.0s]|',
        '  c_base:',
        tc.line,
      ].join('\n');
      const r = await fetch(`${srv.origin}/api/projects/tf-comp/timeline/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tf: badTf, actor: { kind: 'agent' } }),
      });
      expect(r.status, `HTTP status for ${tc.rule}`).toBe(400);
      const body = await r.json();
      expect(body.ok).toBe(false);
      expect(body.rule).toBe(tc.rule);
      expect(body.refusals[0]).toMatchObject({
        line: 5,
        column: 5,
        elementId: 'c_base',
        rule: tc.rule,
      });
    }
    const projAfterRefusals = await (await fetch(`${srv.origin}/api/projects/tf-comp`)).json();
    expect(projAfterRefusals.metadata.revision).toBe(revNow);

    // 6. Windowed apply edits c_top inside 0:00..0:04 while leaving c_later outside 100% untouched!
    const winTf = (await invokeCli(['timeline', '--detail', 'full', '--range', '0:00..0:04', '--max-lines', '0', '--max-chars', '0'])).stdout;
    expect(winTf).toContain('c_top:');
    expect(winTf).not.toContain('[c_later ');
    expect(winTf).not.toContain('c_later:');
    const editedWinTf = winTf
      .replace('mask.0.feather: 14px', 'mask.0.feather: 24px')
      .replace('key.mask.0.progress: 0.0s=0 1.5s=1 ease=inout', 'key.mask.0.progress: @bar1=0 @bar2=1 ease=ease');

    const applyWinRes = await invokeCli(['timeline', 'apply', '-', '--expect-rev', String(revNow), '--json'], {
      stdinText: editedWinTf,
    });
    expect(applyWinRes.code).toBe(0);
    const applyWinJson = JSON.parse(applyWinRes.stdout);
    expect(applyWinJson.ok).toBe(true);
    expect(applyWinJson.ops.every((o) => o.clipId === 'c_top')).toBe(true);

    const finalProj = await (await fetch(`${srv.origin}/api/projects/tf-comp`)).json();
    const cTopFinal = finalProj.timeline.clips.find((c) => c.id === 'c_top');
    const cLaterFinal = finalProj.timeline.clips.find((c) => c.id === 'c_later');
    expect(cTopFinal.masks[0].feather).toBe(24);
    expect(cTopFinal.compositingKeyframes.find((k) => k.beatRef === '@bar2')?.timeSec).toBe(2);
    expect(cLaterFinal.startSec).toBe(6);
    expect(cLaterFinal.masks).toBeUndefined();
  });
});
