import './timeline-format-integration.cases.mjs';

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

function makeRichProject(overrides = {}) {
  const now = '2026-01-01T00:00:00.000Z';
  const base = {
    schemaVersion: 'video-studio.project/1',
    metadata: {
      slug: 'episode-01',
      title: 'Episode 01',
      description: '',
      revision: 10,
      fps: 24,
      canvas: { width: 1080, height: 1920, aspectRatio: '9:16', backgroundColor: '#0b0f17' },
      durationSec: 20,
      theme: 'dark',
      containerTags: { title: '', creator: 'Domios Studio', year: '2026', copyright: '' },
      createdAt: now,
      updatedAt: now,
    },
    mediaBin: [
      {
        id: 'med_theme',
        kind: 'audio',
        name: 'theme.wav',
        relPath: 'media/theme.wav',
        durationSec: 13.4,
        addedAt: now,
      },
      {
        id: 'med_scene1',
        kind: 'html_scene',
        name: 'sc-orbit',
        relPath: 'scenes/sc-orbit/index.html',
        durationSec: 4,
        addedAt: now,
      },
    ],
    timeline: {
      snapEnabled: true,
      snapThresholdPx: 8,
      snapThresholdSec: 0.15,
      rippleEnabled: false,
      zoomPxPerSec: 80,
      tracks: [
        { id: 'trk_scene3d_1', kind: 'scene3d', name: 'Scenes', order: 0, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_video_1', kind: 'video', name: 'Main Video', order: 1, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_overlay_1', kind: 'overlay', name: 'Overlays', order: 2, visible: true, muted: false, solo: false, locked: false, heightPx: 56 },
        { id: 'trk_caption_1', kind: 'caption', name: 'Captions', order: 3, visible: true, muted: false, solo: false, locked: false, heightPx: 48 },
        { id: 'trk_audio_1', kind: 'audio', name: 'Audio', order: 4, visible: true, muted: false, solo: false, locked: false, heightPx: 64 },
      ],
      clips: [
        {
          id: 'sc-orbit',
          trackId: 'trk_scene3d_1',
          mediaId: 'med_scene1',
          name: 'Orbit Scene',
          startSec: 0,
          durationSec: 4,
          inSec: 0,
          outSec: 4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          sceneProps: { speed: 1 },
          keyframes: [],
        },
        {
          id: 'slot_S01_c0',
          trackId: 'trk_video_1',
          mediaId: null,
          name: 'S01',
          startSec: 0,
          durationSec: 4,
          inSec: 0,
          outSec: 4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          refs: [
            {
              id: 'ref_orig_1',
              role: 'original_reference',
              path: 'refs/hero-card.png',
              pinned: true,
            },
          ],
          slot: {
            schemaVersion: 1,
            shotId: 'S01',
            act: 'Act 1',
            cutIndex: 0,
            srcInFrame: 0,
            srcOutFrame: 96,
            gridFrames: 97,
            speedLocked: true,
            guidePasses: [{ kind: 'clay', label: 'Clay Pass', path: 'guides/s01-clay.mp4' }],
            keys: [{ id: 'f000', frameIndex: 0, sourceGuideFrame: 1, path: 'refs/kf-f000.png' }],
            refs: [{ role: 'world', category: 'canon', label: 'World', path: 'refs/street-dusk.png' }],
            prompt: 'Hero steps into neon alley',
            dialogue: 'Ready?',
            beatBar: 1,
            holdFrames: 0,
            gateVerdicts: { guide: 'pass', keys: 'pending' },
            status: 'keys_ok',
            ownerNote: 'Keep silhouette clean against sky',
            takes: [
              { id: 't1', label: 't1', path: 'takes/s01_t1.mp4', createdAt: now },
              { id: 't2', label: 't2', path: 'takes/s01_t2.mp4', createdAt: now },
            ],
            selectedTakeId: null,
          },
        },
        {
          id: 'slot_S02_c0',
          trackId: 'trk_video_1',
          mediaId: null,
          name: 'S02',
          startSec: 4.4,
          durationSec: 6,
          inSec: 0,
          outSec: 6,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          slot: {
            schemaVersion: 1,
            shotId: 'S02',
            act: 'Act 1',
            cutIndex: 0,
            srcInFrame: 96,
            srcOutFrame: 240,
            gridFrames: 145,
            speedLocked: true,
            guidePasses: [{ kind: 'clay', label: 'Clay Pass', path: 'guides/s02-clay.mp4' }],
            keys: [],
            refs: [{ role: 'world', category: 'canon', label: 'World', path: 'refs/rooftop.png' }],
            prompt: 'Wide camera sweep',
            beatBar: 3,
            holdFrames: 0,
            gateVerdicts: { guide: 'pass', keys: 'pass', take: 'pass' },
            status: 'selected',
            takes: [
              { id: 't1', label: 't1', path: 'takes/s02_t1.mp4', createdAt: now },
              { id: 't2', label: 't2', path: 'takes/s02_t2.mp4', createdAt: now },
            ],
            selectedTakeId: 't2',
          },
        },
        {
          id: 'slot_S03_c0',
          trackId: 'trk_video_1',
          mediaId: null,
          name: 'S03',
          startSec: 12,
          durationSec: 3,
          inSec: 0,
          outSec: 3,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          slot: {
            schemaVersion: 1,
            shotId: 'S03',
            act: 'Act 2',
            cutIndex: 0,
            srcInFrame: 240,
            srcOutFrame: 312,
            gridFrames: 73,
            speedLocked: true,
            guidePasses: [],
            keys: [],
            refs: [],
            prompt: 'Reveal close-up',
            holdFrames: 0,
            gateVerdicts: {},
            status: 'hold',
            holdReason: 'Lighting pass needed',
            ownerNote: 'Hold until dusk pass',
            takes: [{ id: 't1', label: 't1', path: 'takes/s03_t1.mp4', createdAt: now }],
            selectedTakeId: null,
          },
        },
        {
          id: 'ov_cap1',
          trackId: 'trk_overlay_1',
          mediaId: null,
          name: 'Title Overlay',
          startSec: 0,
          durationSec: 8,
          inSec: 0,
          outSec: 8,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          overlay: {
            overlayId: 'karaoke',
            overlayDir: 'overlays/karaoke',
            manifest: {
              schema: 'video-studio.overlay/1',
              id: 'karaoke',
              name: 'Karaoke',
              kind: 'caption',
              entry: 'overlay.html',
              params: [
                { key: 'fontSize', label: 'Font Size', type: 'number', default: 42, min: 16, max: 72 },
                { key: 'fontFamily', label: 'Font', type: 'font', default: 'Inter', allowedFonts: ['Inter', 'Georgia'] },
              ],
            },
            params: { fontSize: 42, fontFamily: 'Inter' },
          },
        },
        {
          id: 'theme',
          trackId: 'trk_audio_1',
          mediaId: 'med_theme',
          name: 'theme',
          startSec: 0,
          durationSec: 13.4,
          inSec: 0,
          outSec: 13.4,
          playbackRate: 1,
          volume: 1,
          muted: false,
          keyframes: [],
          appLink: {
            kind: 'app-link',
            app: 'audio',
            project: 'theme',
            target: 'mix',
            revision: 7,
            follow: 'latest',
          },
        },
      ],
      effectRegions: [
        {
          id: 'fx_rev_01',
          kind: 'reveal',
          upperClipId: 'sc-orbit',
          lowerClipId: 'slot_S01_c0',
          startSec: 2,
          endSec: 3.2,
          label: 'Diagonal reveal',
          params: { direction: 'se', duration: 1.2, startFrame: 48, lengthFrames: 29, bandWidth: 0.08, angleDeg: 25 },
        },
      ],
    },
    captions: {
      activeTrackId: 'cap_en',
      tracks: [
        {
          id: 'cap_en',
          language: 'en',
          label: 'English',
          cues: [
            { id: 'cue_01', startSec: 0.5, endSec: 2.5, text: 'Hello world' },
            { id: 'cue_02', startSec: 3.0, endSec: 5.0, text: 'Second line' },
          ],
        },
      ],
    },
    beatGrid: { bpm: 120, fps: 24, beats: [] },
    musicLock: null,
    comments: [],
    markers: [],
    changeLog: [],
    ownerCutTimestamps: {},
  };
  return { ...base, ...overrides };
}

function make200ElementProject() {
  const now = '2026-01-01T00:00:00.000Z';
  const clips = [];
  let cursor = 0;
  // Build 200 shot slots across V1 (with several dense short-clip runs AND spaced shots)
  for (let i = 1; i <= 200; i++) {
    const idStr = `S${String(i).padStart(3, '0')}`;
    // Dense runs of 12 short clips (1.2s each, 0 gap) interspersed with normal 3.0s shots + 0.5s gaps
    const inDenseRun = (i >= 2 && i <= 13) || (i >= 50 && i <= 65) || (i >= 120 && i <= 135);
    const dur = inDenseRun ? 1.2 : 2.5;
    const gap = inDenseRun ? 0 : i % 10 === 0 ? 0.5 : 0;
    cursor = Math.round((cursor + gap) * 1000) / 1000;
    const frames = Math.round(dur * 24);
    clips.push({
      id: `slot_${idStr}`,
      trackId: 'trk_video_1',
      mediaId: null,
      name: idStr,
      startSec: cursor,
      durationSec: dur,
      inSec: 0,
      outSec: dur,
      playbackRate: 1,
      volume: 1,
      muted: false,
      keyframes: [],
      slot: {
        schemaVersion: 1,
        shotId: idStr,
        act: `Act ${Math.ceil(i / 50)}`,
        cutIndex: 0,
        srcInFrame: 0,
        srcOutFrame: frames,
        gridFrames: frames + 1,
        speedLocked: true,
        guidePasses: [{ kind: 'clay', label: 'Clay', path: `guides/${idStr}.mp4` }],
        keys: [],
        refs: [{ role: 'world', category: 'canon', label: 'World', path: `refs/${idStr}.png` }],
        prompt: `Shot ${idStr} description`,
        holdFrames: 0,
        gateVerdicts: { guide: 'pass' },
        status: 'keys_ok',
        takes: [],
        selectedTakeId: null,
      },
    });
    cursor = Math.round((cursor + dur) * 1000) / 1000;
  }

  return {
    schemaVersion: 'video-studio.project/1',
    metadata: {
      slug: 'feature-200',
      title: 'Feature 200 Cut',
      description: '',
      revision: 91,
      fps: 24,
      canvas: { width: 1920, height: 1080, aspectRatio: '16:9', backgroundColor: '#0b0f17' },
      durationSec: cursor,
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
        { id: 'trk_video_1', kind: 'video', name: 'Main Video', order: 0, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
      ],
      clips,
      effectRegions: [],
    },
    captions: { activeTrackId: null, tracks: [] },
    beatGrid: { bpm: 120, fps: 24, beats: [] },
    musicLock: null,
    comments: [],
    markers: [],
    changeLog: [],
    ownerCutTimestamps: {},
  };
}

// ============================================================================
// 1. Parser Positive & Negative Tests (Exact Line & Column)
// ============================================================================

describe('Timeline Format (@tf 1) Parser', () => {
  it('parses every valid element, modifier, FX region, @dest, linked audio, and extensible namespaced meta', () => {
    const tf = [
      '@tf 1',
      '@project episode-01 rev 18  fps 24  aspect 9:16  music locked drop=bar9 duration 20.0s',
      '# window 0:00..0:20 of 0:20, 7 of 7 elements  detail=full',
      '# ▲ cmt_01 0:08.00 [S01] open "Check glow"',
      'V2 scenes : |[sc-orbit scene 4.0s] -2.0- [sc-city scene 6.0s]| [curves]',
      'V1 video  : |[S01 clay 4.0s 1.0x! (>=2s,<=6s)] ~xfade .5~ [S02 t2 6.0s 1.0x! (=S02)] -0.4- [S03 !hold 3.0s @bar9] [12 clips 0:41..0:58 avg 1.4s id=run_V1_01]|',
      '  S01:',
      '    slot.src: 0..96',
      '    gate.guide: pass',
      '    ref.original_reference: refs/hero-card.png [pinned]',
      '    ref.world: refs/street-dusk.png',
      '    music.chord: Am',
      '    music.bar: 9',
      '    owner.note: Keep silhouette clean',
      'OV1 overlay : |[ov_cap1 karaoke 8.0s]|',
      'C1 captions : |-0.5-[cue_01 2.0s] -0.5- [cue_02 2.0s]|',
      'A1 audio  : |[theme ⇄audio:theme@r7 13.4s duck -12dB<V1]| [muted]',
      'FX        : reveal(V2>V1 2.0s..3.2s dir=se) #fx_rev_01',
      '    fx.param.bandWidth: 0.08',
      'FX        : blend(V2>V1 0.0s..1.0s mode=screen)',
      'FX        : pip(V2>V1 4.0s..6.0s corner=br size=25)',
      '@dest reply_4x5 4:5 1080x1350 30fps -16.0LUFS framing=crop',
    ].join('\n');

    const res = parseTimelineFormat(tf);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.ast.project).toMatchObject({
      slug: 'episode-01',
      rev: 18,
      fps: 24,
      aspect: '9:16',
      musicState: 'locked',
      dropRef: 'bar9',
    });
    expect(res.ast.window).toMatchObject({ startSec: 0, endSec: 20 });
    expect(res.ast.lanes).toHaveLength(5);

    const v1 = res.ast.lanes[1];
    expect(v1.items[0]).toMatchObject({ id: 'S01', tag: 'clay', durationSec: 4 });
    expect(v1.items[0].speed).toMatchObject({ value: 1, locked: true });
    expect(v1.items[0].constraints).toHaveLength(2);
    expect(v1.separators[0]).toMatchObject({ type: 'transition', transType: 'crossfade', durationSec: 0.5 });
    expect(v1.items[2].anchor).toMatchObject({ ref: 'bar9' });
    expect(v1.items[3]).toMatchObject({ type: 'merged_run', count: 12, id: 'run_V1_01', avgSec: 1.4 });

    const a1 = res.ast.lanes[4];
    expect(a1.flags).toEqual(['muted']);
    expect(a1.items[0]).toMatchObject({ id: 'theme', tag: '⇄audio:theme@r7', durationSec: 13.4 });
    expect(a1.items[0].duck).toMatchObject({ targetDb: -12, triggerLane: 'V1' });

    const s01Meta = res.ast.metaBlocks.get('S01');
    expect(s01Meta.find((m) => m.key === 'music.chord')?.value).toBe('Am');
    expect(s01Meta.find((m) => m.key === 'owner.note')?.value).toBe('Keep silhouette clean');
    expect(res.ast.fx).toHaveLength(3);
    expect(res.ast.fx[0]).toMatchObject({ kind: 'reveal', id: 'fx_rev_01', params: { direction: 'se' } });
    expect(res.ast.destinations).toHaveLength(1);
  });

  it('reports exact line and column for negative syntax cases', () => {
    // 1. Unsupported TF version
    const rVer = parseTimelineFormat('@tf 2\n@project demo rev 1 fps 24 aspect 16:9\n');
    expect(rVer.ok).toBe(false);
    expect(rVer.errors[0]).toMatchObject({ line: 1, column: 1, rule: 'unsupported_tf_version' });

    // 2. Unclosed element bracket
    const badBracket = [
      '@tf 1',
      '@project demo rev 1 fps 24 aspect 16:9',
      'V1 video : |[S01 clay 4.0s] [S02 take2 6.0s|',
    ].join('\n');
    const rBracket = parseTimelineFormat(badBracket);
    expect(rBracket.ok).toBe(false);
    expect(rBracket.errors[0]).toMatchObject({
      line: 3,
      column: badBracket.split('\n')[2].indexOf('[S02') + 1,
      rule: 'syntax_error',
    });

    // 3. Invalid gap duration
    const badGap = [
      '@tf 1',
      '@project demo rev 1 fps 24 aspect 16:9',
      'V1 video : |[S01 4.0s] -abc- [S02 6.0s]|',
    ].join('\n');
    const rGap = parseTimelineFormat(badGap);
    expect(rGap.ok).toBe(false);
    expect(rGap.errors[0]).toMatchObject({
      line: 3,
      column: badGap.split('\n')[2].indexOf('-abc-') + 1,
      rule: 'syntax_error',
    });

    // 4. Orphan indented meta line
    const orphanMeta = [
      '@tf 1',
      '@project demo rev 1 fps 24 aspect 16:9',
      '    music.chord: Am',
    ].join('\n');
    const rOrphan = parseTimelineFormat(orphanMeta);
    expect(rOrphan.ok).toBe(false);
    expect(rOrphan.errors[0]).toMatchObject({ line: 3, column: 5, rule: 'syntax_error' });

    // 5. Unknown transition type
    const badTrans = [
      '@tf 1',
      '@project demo rev 1 fps 24 aspect 16:9',
      'V1 video : |[S01 4.0s] ~spin .5~ [S02 6.0s]|',
    ].join('\n');
    const rTrans = parseTimelineFormat(badTrans);
    expect(rTrans.ok).toBe(false);
    expect(rTrans.errors[0]).toMatchObject({
      line: 3,
      column: badTrans.split('\n')[2].indexOf('spin') + 1,
      rule: 'syntax_error',
    });
  });
});

// ============================================================================
// 2. Exact No-Op Round Trip & Diff-to-Ops Unit Proofs
// ============================================================================

describe('Timeline Format (@tf 1) Printer, No-Op Round Trip & Diff-to-Ops', () => {
  it('guarantees exact 0-op no-op round trip across cut, full, overview, --lane, and show', () => {
    const project = makeRichProject();
    for (const opts of [
      { detail: 'cut' },
      { detail: 'full', maxLines: 0, maxChars: 0 },
      { detail: 'overview' },
      { lane: 'V1', maxLines: 0, maxChars: 0 },
    ]) {
      const printed = printTimelineFormat(project, opts);
      const plan = planTimelineFormatApply(project, printed.text, { actor: { kind: 'agent' } });
      expect(plan.ok, `failed for opts=${JSON.stringify(opts)}: ${JSON.stringify(plan.refusals)}`).toBe(true);
      expect(plan.ops, `expected 0 ops for opts=${JSON.stringify(opts)}`).toEqual([]);
    }

    const shown = showElement(project, 'S01');
    expect(shown.text).toContain('owner.note: Keep silhouette clean against sky');
    expect(shown.text).toContain('ref.original_reference: refs/hero-card.png [pinned]');
    const showPlan = planTimelineFormatApply(project, shown.text, { actor: { kind: 'agent' } });
    expect(showPlan.ok).toBe(true);
    expect(showPlan.ops).toEqual([]);
  });

  it('diffs reorder, gaps, transitions, anchors (@barN/@12.5s/@drop), constraints, FX, duck, and writable full meta', () => {
    const project = makeRichProject({
      musicLock: { track: 'bg.wav', startS: 0, dropFrame: 240, fps: 24, state: 'locked' },
    });

    // 1. Reorder S01 and S02 + close gap + add crossfade + anchor S03 to @drop (240/24 = 10.0s -> use @bar7 = 12.0s)
    const tfReorder = [
      '@tf 1',
      '@project episode-01 rev 10  fps 24  aspect 9:16  music locked drop=bar6',
      'V2 scenes : |[sc-orbit scene 4.0s]|',
      'V1 video  : |[S02 t2 6.0s 1.0x!] ~xfade .5~ [S01 clay 4.0s 1.0x! (>=2s,<=4s)] [S03 !hold 3.0s @bar7]|',
      'A1 audio  : |[theme ⇄audio:theme@r7 13.4s duck -12dB<V1]|',
      'FX        : reveal(V2>V1 2.0s..3.2s dir=sw) #fx_rev_01',
      'FX        : pip(V2>V1 0.5s..2.0s corner=tr size=33)',
    ].join('\n');

    const plan = planTimelineFormatApply(project, tfReorder, { actor: { kind: 'agent' } });
    expect(plan.ok, JSON.stringify(plan.refusals)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'move_clip' && o.clipId === 'slot_S02_c0' && o.startSec === 0)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'move_clip' && o.clipId === 'slot_S01_c0' && o.startSec === 6)).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_transition' && o.clipId === 'slot_S01_c0' && o.transition?.type === 'crossfade')).toBe(true);
    expect(plan.ops.some((o) => o.op === 'set_duck' && o.clipId === 'theme' && o.targetDb === -12 && o.triggerTrackId === 'trk_video_1')).toBe(true);
    expect(plan.ops.some((o) => o.op === 'update_effect_region' && o.id === 'fx_rev_01' && o.params?.direction === 'sw')).toBe(true);
    expect(plan.ops.some((o) => o.op === 'add_effect_region' && o.kind === 'pip' && o.params?.corner === 'tr')).toBe(true);

    // 2. Anchor @drop (10.0s) and @12.5s and (=S01) constraint
    const tfAnchors = [
      '@tf 1',
      '@project episode-01 rev 10  fps 24  aspect 9:16  music locked',
      'V1 video  : |[S01 clay 4.0s 1.0x!][S02 t2 4.0s 1.0x! (=S01) @drop][S03 !hold 3.0s @15.0s]|',
    ].join('\n');
    const planAnch = planTimelineFormatApply(project, tfAnchors, { actor: { kind: 'agent' } });
    expect(planAnch.ok, JSON.stringify(planAnch.refusals)).toBe(true);
    expect(planAnch.ops.some((o) => o.op === 'move_clip' && o.clipId === 'slot_S02_c0' && o.startSec === 10)).toBe(true);
    expect(planAnch.ops.some((o) => o.op === 'move_clip' && o.clipId === 'slot_S03_c0' && o.startSec === 15)).toBe(true);

    // 3. Writable full-detail meta edits: ref.world, gate.keys, slot.src
    const tfMeta = [
      '@tf 1',
      '@project episode-01 rev 10  fps 24  aspect 9:16  music locked',
      '# window 0:00..0:04 of 0:15, 1 of 6 elements  detail=full',
      'V1 video  : |[S01 clay 4.0s 1.0x!]|',
      '  S01:',
      '    slot.src: 0..72',
      '    slot.status: keys_ok',
      '    gate.keys: pass',
      '    ref.original_reference: refs/hero-card.png [pinned]',
      '    ref.world: refs/street-dusk-v2.png',
      '    owner.note: Keep silhouette clean against sky',
    ].join('\n');
    const planMeta = planTimelineFormatApply(project, tfMeta, { actor: { kind: 'agent' } });
    expect(planMeta.ok, JSON.stringify(planMeta.refusals)).toBe(true);
    expect(planMeta.ops.some((o) => o.op === 'trim_clip' && o.clipId === 'slot_S01_c0' && o.durationSec === 3)).toBe(true);
    expect(planMeta.ops.some((o) => o.op === 'slot_gate' && o.gate === 'keys' && o.verdict === 'pass')).toBe(true);
    expect(planMeta.ops.some((o) => o.op === 'slot_set' && o.refs?.some((r) => r.role === 'world' && r.path === 'refs/street-dusk-v2.png'))).toBe(true);
  });
});

// ============================================================================
// 3. owner.note 403 Refusal & Complete Non-Mutating Refusal Matrix
// ============================================================================

describe('Timeline Format (@tf 1) Mandatory Refusal Catalogue', () => {
  it('refuses agent edits/deletions of owner.note with HTTP 403 owner_field / readonly_field, while allowing owner', () => {
    const project = makeRichProject();
    const shown = showElement(project, 'S01').text;
    const edited = shown.replace(
      'owner.note: Keep silhouette clean against sky',
      'owner.note: Agent tried to overwrite this note',
    );

    // Agent -> 403 owner_field / readonly_field
    const agentRes = planTimelineFormatApply(project, edited, { actor: { kind: 'agent' } });
    expect(agentRes.ok).toBe(false);
    expect(agentRes.ops).toEqual([]);
    expect(agentRes.refusals[0]).toMatchObject({
      status: 403,
      code: 'owner_field',
      rule: 'readonly_field',
      elementId: 'S01',
    });
    expect(agentRes.refusals[0].line).toBeGreaterThan(1);
    expect(agentRes.refusals[0].column).toBe(5);

    // Agent deleting owner.note line from full slot block -> 403 owner_field / readonly_field
    const deleted = shown
      .split('\n')
      .filter((l) => !l.includes('owner.note:'))
      .join('\n');
    const delRes = planTimelineFormatApply(project, deleted, { actor: { kind: 'agent' } });
    expect(delRes.ok).toBe(false);
    expect(delRes.refusals[0]).toMatchObject({
      status: 403,
      code: 'owner_field',
      rule: 'readonly_field',
    });

    // Owner -> allowed!
    const ownerRes = planTimelineFormatApply(project, edited, { actor: { kind: 'owner' } });
    expect(ownerRes.ok).toBe(true);
    expect(ownerRes.ops.some((o) => o.op === 'slot_set' && o.ownerNote === 'Agent tried to overwrite this note')).toBe(true);
  });

  it('enforces every refusal rule with zero ops emitted', () => {
    const nowMs = Date.now();
    const project = makeRichProject({
      ownerCutTimestamps: { slot_S01_c0: nowMs - 2000 },
      musicLock: { track: 'theme', clipId: 'theme', startS: 0, dropFrame: 96, fps: 24, state: 'locked' },
    });
    // Add a running generation box
    project.timeline.clips.push({
      id: 'gen_01',
      trackId: 'trk_video_1',
      mediaId: null,
      name: 'Gen 01',
      startSec: 16,
      durationSec: 4,
      inSec: 0,
      outSec: 4,
      playbackRate: 1,
      volume: 1,
      muted: false,
      keyframes: [],
      generation: {
        id: 'g_01',
        status: 'running',
        progress: 42,
        refs: [],
      },
    });

    const cases = [
      {
        name: 'revision_conflict',
        tf: '@tf 1\n@project episode-01 rev 9 fps 24 aspect 9:16 music locked\nV1 video : |[S01 clay 4.0s 1.0x!]|',
        rule: 'revision_conflict',
        status: 409,
      },
      {
        name: 'unknown_id',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S99 clay 4.0s]|',
        rule: 'unknown_id',
        status: 404,
      },
      {
        name: 'unknown_lane',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV9 video : |[S01 clay 4.0s]|',
        rule: 'unknown_lane',
        status: 404,
      },
      {
        name: 'lane_kind_mismatch',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[theme 13.4s]|',
        rule: 'lane_kind_mismatch',
        status: 400,
      },
      {
        name: 'slot_speed_locked',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S02 t2 6.0s 1.5x]|',
        rule: 'slot_speed_locked',
        status: 409,
      },
      {
        name: 'slot_on_hold',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S03 !hold 3.0s 1.0x! @12.0s]|\n  S03:\n    take.selected: t1',
        rule: 'slot_on_hold',
        status: 409,
      },
      {
        name: 'overlap',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S01 clay 4.0s 1.0x!][S02 t2 6.0s 1.0x! @3.5s]|',
        rule: 'overlap',
        status: 409,
      },
      {
        name: 'anchor_conflict',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S01 clay 4.0s 1.0x!][S02 t2 6.0s 1.0x!][S03 !hold 3.0s @bar2]|',
        rule: 'anchor_conflict',
        status: 409,
      },
      {
        name: 'constraint_violation',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S02 t2 6.0s 1.0x! (<=4s)]|',
        rule: 'constraint_violation',
        status: 400,
      },
      {
        name: 'owner_cut_conflict',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |-1.0-[S01 clay 4.0s 1.0x!]|',
        rule: 'owner_cut_conflict',
        status: 409,
      },
      {
        name: 'original_reference_pinned',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S01 clay 4.0s 1.0x!]|\n  S01:\n    ref.original_reference: refs/hacked.png',
        rule: 'original_reference_pinned',
        status: 403,
      },
      {
        name: 'generation_box_locked',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[gen_01 gen42% 4.0s @18.0s]|',
        rule: 'generation_box_locked',
        status: 409,
      },
      {
        name: 'invalid_param_value',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nOV1 overlay : |[ov_cap1 karaoke 8.0s]|\n  ov_cap1:\n    overlay.param.fontSize: 120',
        rule: 'invalid_param_value',
        status: 400,
      },
      {
        name: 'music_lock_mismatch',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nA1 audio : |-1.0-[theme ⇄audio:theme@r7 13.4s]|',
        rule: 'music_lock_mismatch',
        status: 409,
      },
      {
        name: 'readonly_field',
        tf: '@tf 1\n@project episode-01 rev 10 fps 24 aspect 9:16 music locked\nV1 video : |[S02 t2 6.0s 1.0x! @4.4s]|\n  S02:\n    take.count: 99',
        rule: 'readonly_field',
        status: 400,
      },
    ];

    for (const tc of cases) {
      const res = planTimelineFormatApply(project, tc.tf, {
        actor: { kind: 'agent' },
        nowMs,
      });
      expect(res.ok, `Case "${tc.name}" should have been refused`).toBe(false);
      expect(res.ops, `Case "${tc.name}" must emit 0 ops`).toEqual([]);
      expect(res.refusals[0].rule, `Case "${tc.name}" rule mismatch`).toBe(tc.rule);
      expect(res.refusals[0].status, `Case "${tc.name}" status mismatch`).toBe(tc.status);
    }
  });
});

// ============================================================================
// 4. 200-Element Project: Budgets, Degradation, Dense-Run Merge, Exact-Once Paging & Windowed Apply
// ============================================================================

describe('Timeline Format (@tf 1) 200-Element Scale Guarantees', () => {
  it('stays strictly within 60-line / 8000-char budget at full, cut, and overview with explicit degradation header', () => {
    const project = make200ElementProject();

    for (const detail of ['full', 'cut', 'overview']) {
      const res = printTimelineFormat(project, { detail, maxLines: 60, maxChars: 8000 });
      expect(res.lineCount).toBeLessThanOrEqual(60);
      expect(res.charCount).toBeLessThanOrEqual(8000);
      // Must parse cleanly back!
      const parsed = parseTimelineFormat(res.text);
      expect(parsed.ok, `printed ${detail} failed to parse: ${JSON.stringify(parsed.errors)}`).toBe(true);

      if (detail === 'full') {
        expect(res.degraded).toBeTruthy();
        expect(res.text).toContain('degraded=');
      }
    }

    // Tight budget forces multi-step degradation all the way to Page 1 — NEVER silently truncates!
    const tight = printTimelineFormat(project, { detail: 'full', maxLines: 12, maxChars: 350 });
    expect(tight.lineCount).toBeLessThanOrEqual(12);
    expect(tight.charCount).toBeLessThanOrEqual(350);
    expect(tight.degraded).toContain('full->overview+page1');
    expect(tight.text).toContain('page=1/');
    expect(tight.text).toContain('next="vs timeline --page 2');
  });

  it('merges dense short-clip runs in overview, unpacks via --expand, and refuses editing merged runs directly', () => {
    const project = make200ElementProject();
    const overview = printTimelineFormat(project, { detail: 'overview', maxLines: 60, maxChars: 8000 });

    expect(overview.mergedRuns.length).toBeGreaterThanOrEqual(3);
    const firstRun = overview.mergedRuns[0];
    expect(overview.text).toContain(`id=${firstRun.id}`);
    expect(overview.text).toMatch(/\[\d+ clips \d+:\d+.*\.\.\d+:\d+.* avg \d+\.\ds id=run_V1_01\]/);

    // No-op round trip with merged runs intact -> 0 ops!
    const noOp = planTimelineFormatApply(project, overview.text, { actor: { kind: 'agent' } });
    expect(noOp.ok, JSON.stringify(noOp.refusals)).toBe(true);
    expect(noOp.ops).toEqual([]);

    // Editing a merged run directly -> merged_run_readonly!
    const tampered = overview.text.replace(
      `[${firstRun.count} clips`,
      `[${firstRun.count + 1} clips`,
    );
    const refused = planTimelineFormatApply(project, tampered, { actor: { kind: 'agent' } });
    expect(refused.ok).toBe(false);
    expect(refused.refusals[0].rule).toBe('merged_run_readonly');
    expect(refused.ops).toEqual([]);

    // --expand <runId> unpacks ONLY that run while keeping others merged
    const expandedOne = printTimelineFormat(project, {
      detail: 'overview',
      expand: firstRun.id,
      maxLines: 60,
      maxChars: 8000,
    });
    expect(expandedOne.text).not.toContain(`id=${firstRun.id}`);
    expect(expandedOne.text).toContain('[S002 1.2s]');
    expect(expandedOne.text).toContain(`id=${overview.mergedRuns[1].id}`);
  });

  it('exact-once pagination visits EVERY SINGLE ONE of the 200 elements across pages 1..K (zero skips, zero duplicates)', () => {
    const project = make200ElementProject();
    const expectedIds = new Set(project.timeline.clips.map((c) => c.slot.shotId));
    expect(expectedIds.size).toBe(200);

    // Test at cut detail with tight char budget so we get multiple pages
    const seen = [];
    const firstPage = printTimelineFormat(project, {
      detail: 'cut',
      page: 1,
      maxLines: 20,
      maxChars: 1500,
    });
    expect(firstPage.totalPages).toBeGreaterThan(3);

    for (let p = 1; p <= firstPage.totalPages; p++) {
      const pageRes = printTimelineFormat(project, {
        detail: 'cut',
        page: p,
        maxLines: 20,
        maxChars: 1500,
      });
      expect(pageRes.lineCount).toBeLessThanOrEqual(20);
      expect(pageRes.charCount).toBeLessThanOrEqual(1500);
      expect(pageRes.page).toBe(p);
      expect(pageRes.totalPages).toBe(firstPage.totalPages);
      expect(pageRes.text).toContain(`page=${p}/${firstPage.totalPages}`);

      // Also verify every element ID actually parses out of the printed TF text!
      const parsed = parseTimelineFormat(pageRes.text);
      expect(parsed.ok, JSON.stringify(parsed.errors)).toBe(true);
      const parsedIds = parsed.ast.lanes.flatMap((l) => l.items.map((it) => it.id));
      expect(parsedIds).toEqual(pageRes.elementIds);
      seen.push(...parsedIds);
    }

    // Exact-once guarantee: 200 total, 200 unique, 0 skips, 0 duplicates!
    expect(seen.length).toBe(200);
    const seenSet = new Set(seen);
    expect(seenSet.size).toBe(200);
    for (const id of expectedIds) {
      expect(seenSet.has(id)).toBe(true);
    }
  });

  it('windowed apply touches ONLY elements inside # window and refuses boundary escapes unless --allow-outside', () => {
    const project = make200ElementProject();
    // Pick shot S020 (around 31.4s, surrounded by a 0.5s gap before S020)
    const s20 = project.timeline.clips.find((c) => c.slot.shotId === 'S020');
    const winRes = printTimelineFormat(project, {
      around: 'S020',
      spanSec: 12,
      detail: 'cut',
    });
    expect(winRes.text).toContain('# window ');
    expect(winRes.text).toContain('[S020 ');
    expect(winRes.shownElements).toBeLessThan(15);

    // 1. Unchanged window -> 0 ops!
    const noOp = planTimelineFormatApply(project, winRes.text, { actor: { kind: 'agent' } });
    expect(noOp.ok, JSON.stringify(noOp.refusals)).toBe(true);
    expect(noOp.ops).toEqual([]);

    // 2. Close the -0.5- gap before S020 -> ONLY moves clips inside window!
    expect(winRes.text).toContain(' -0.5- [S020 ');
    const closedGapTf = winRes.text.replace(' -0.5- [S020 ', '[S020 ');
    const closePlan = planTimelineFormatApply(project, closedGapTf, { actor: { kind: 'agent' } });
    expect(closePlan.ok, JSON.stringify(closePlan.refusals)).toBe(true);
    expect(closePlan.ops.length).toBeGreaterThan(0);
    const windowClipIds = new Set(
      winRes.elementIds.map((eid) => project.timeline.clips.find((c) => c.slot.shotId === eid)?.id),
    );
    for (const op of closePlan.ops) {
      expect(windowClipIds.has(op.clipId)).toBe(true);
    }
    expect(s20.id).toBe('slot_S020');

    // 3. Push clips past the window end -> window_boundary_conflict (409)!
    const escapedTf = winRes.text.replace(' -0.5- [S020 ', ' -20.0- [S020 ');
    const escRefused = planTimelineFormatApply(project, escapedTf, { actor: { kind: 'agent' } });
    expect(escRefused.ok).toBe(false);
    expect(escRefused.refusals[0]).toMatchObject({
      rule: 'window_boundary_conflict',
      status: 409,
    });
    expect(escRefused.ops).toEqual([]);

    // 4. With allowOutside: true on a trailing-window move (around S200 where space after window is empty), allowed!
    const tailWin = printTimelineFormat(project, { around: 'S200', spanSec: 10, detail: 'cut' });
    const tailMoved = tailWin.text.replace(' -0.5- [S200 ', ' -15.0- [S200 ');
    const tailBlocked = planTimelineFormatApply(project, tailMoved, { actor: { kind: 'agent' } });
    expect(tailBlocked.ok).toBe(false);
    expect(tailBlocked.refusals[0].rule).toBe('window_boundary_conflict');

    const tailAllowed = planTimelineFormatApply(project, tailMoved, {
      actor: { kind: 'agent' },
      allowOutside: true,
    });
    expect(tailAllowed.ok, JSON.stringify(tailAllowed.refusals)).toBe(true);
    expect(tailAllowed.ops.some((o) => o.op === 'move_clip' && o.clipId === 'slot_S200')).toBe(true);
  });
});

// ============================================================================
// 5. Full End-to-End HTTP Endpoints & `vs` CLI Integration (Zero GPU / Zero Video)
// ============================================================================
