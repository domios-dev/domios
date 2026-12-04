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
