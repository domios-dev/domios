import { describe, expect, it } from 'vitest';
import { API_ROUTES, ClipStatusPatchSchema, apiUrl } from './api-contract';
import {
  AspectRatioSchema,
  ClipRefRoleSchema,
  ClipStatusSchema,
  DESTINATION_SAFE_ZONES,
  EngineAdapterManifestSchema,
  ExportPresetSchema,
  GenerationStatusSchema,
  OPEN_HANDLE_NAMES,
  OpenHandlePayloadSchema,
  ProjectStateSchema,
  StudioConfigSchema,
  createEmptyProjectState,
  validateOpenHandlePayload,
  type ClipKeyframe,
  type TimelineClip,
  type TimelineState,
} from './schema';
import {
  MIN_CLIP_DURATION_SEC,
  addClip,
  canRedo,
  canUndo,
  computeAspectFramingCrop,
  computeMagneticSnap,
  createHistory,
  deleteClip,
  evaluateClipAtTimelineTime,
  evaluateEasing,
  extractBeatTimesSec,
  formatSrtTimestamp,
  generateMusicDuckingKeyframes,
  getClipEndSec,
  getTimelineDurationSec,
  getTrackClips,
  hasTrackOverlap,
  interpolateClipKeyframes,
  moveClip,
  parseSrtTimestamp,
  parseSrtToCues,
  pushHistory,
  redoHistory,
  removeKeyframe,
  serializeCuesToSrt,
  setClipStatus,
  splitClipAtPlayhead,
  trimClipEnd,
  trimClipStart,
  undoHistory,
  upsertKeyframe,
  validateExportFps,
} from './timeline-ops';

function makeBaseTimeline(overrides: Partial<TimelineState> = {}): TimelineState {
  return {
    snapEnabled: true,
    snapThresholdPx: 8,
    snapThresholdSec: 0.15,
    rippleEnabled: false,
    zoomPxPerSec: 80,
    tracks: [
      {
        id: 'trk_video_1',
        kind: 'video',
        name: 'Main Video',
        order: 0,
        visible: true,
        muted: false,
        solo: false,
        locked: false,
        heightPx: 68,
      },
      {
        id: 'trk_overlay_1',
        kind: 'overlay',
        name: 'Overlays',
        order: 1,
        visible: true,
        muted: false,
        solo: false,
        locked: false,
        heightPx: 56,
      },
    ],
    clips: [],
    ...overrides,
  };
}

function makeClip(overrides: Partial<TimelineClip> & { id: string }): TimelineClip {
  const durationSec = overrides.durationSec ?? 4;
  const inSec = overrides.inSec ?? 0;
  const outSec = overrides.outSec ?? inSec + durationSec;
  return {
    trackId: 'trk_video_1',
    mediaId: 'med_1',
    name: `Clip ${overrides.id}`,
    startSec: 0,
    durationSec,
    inSec,
    outSec,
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
    transitionIn: null,
    transitionOut: null,
    ...overrides,
  };
}

describe('timeline-ops: addClip & immutability', () => {
  it('adds clips immutably without mutating the original timeline or input clip', () => {
    const initial = makeBaseTimeline();
    const clipA = makeClip({ id: 'clip_a', startSec: 0, durationSec: 5 });

    const next = addClip(initial, clipA);

    expect(initial.clips).toHaveLength(0);
    expect(next.clips).toHaveLength(1);
    expect(next.clips[0].id).toBe('clip_a');
    expect(next.clips[0]).not.toBe(clipA);
    expect(getTimelineDurationSec(next)).toBe(5);
  });

  it('rejects adding a clip to an unknown track or with duplicate id', () => {
    const tl = addClip(makeBaseTimeline(), makeClip({ id: 'clip_a', startSec: 0, durationSec: 3 }));

    expect(() =>
      addClip(tl, makeClip({ id: 'clip_b', trackId: 'trk_missing', startSec: 3, durationSec: 2 })),
    ).toThrow(/does not exist/);

    expect(() =>
      addClip(tl, makeClip({ id: 'clip_a', startSec: 5, durationSec: 2 })),
    ).toThrow(/already exists/);
  });

  it('shifts downstream clips on the same track during ripple add without overlaps', () => {
    let tl = makeBaseTimeline();
    tl = addClip(tl, makeClip({ id: 'clip_1', startSec: 0, durationSec: 4 }));
    tl = addClip(tl, makeClip({ id: 'clip_2', startSec: 4, durationSec: 3 }));

    const inserted = addClip(
      tl,
      makeClip({ id: 'clip_insert', startSec: 4, durationSec: 2 }),
      { ripple: true },
    );

    const trackClips = getTrackClips(inserted, 'trk_video_1');
    expect(trackClips.map((c) => [c.id, c.startSec, getClipEndSec(c)])).toEqual([
      ['clip_1', 0, 4],
      ['clip_insert', 4, 6],
      ['clip_2', 6, 9],
    ]);
    expect(hasTrackOverlap(inserted, 'trk_video_1')).toBe(false);
  });
});

describe('timeline-ops: moveClip & magnetic snapping', () => {
  it('snaps leading edge to neighboring clip end and trailing edge to clip start', () => {
    let tl = makeBaseTimeline({ snapEnabled: true, snapThresholdSec: 0.2 });
    tl = addClip(tl, makeClip({ id: 'clip_1', startSec: 0, durationSec: 5 }));
    tl = addClip(tl, makeClip({ id: 'clip_2', startSec: 10, durationSec: 3 }));

    // Drag clip_2 leading edge close to clip_1's end (5.0s)
    const movedLead = moveClip(tl, 'clip_2', 5.12);
    expect(movedLead.snap.didSnap).toBe(true);
    expect(movedLead.snap.snapSource).toBe('clip_end');
    expect(movedLead.snap.snappedSec).toBe(5);
    expect(movedLead.timeline.clips.find((c) => c.id === 'clip_2')?.startSec).toBe(5);

    // Drag a 2s clip so its trailing edge is near clip_2's start (10.0s)
    const snapEnd = computeMagneticSnap(tl, 7.9, 2, { thresholdSec: 0.2 });
    expect(snapEnd.didSnap).toBe(true);
    expect(snapEnd.snapSource).toBe('clip_start');
    expect(snapEnd.snappedSec).toBe(8);
  });

  it('snaps to playhead and clamps negative start positions to 0', () => {
    let tl = makeBaseTimeline({ snapEnabled: true, snapThresholdSec: 0.15 });
    tl = addClip(tl, makeClip({ id: 'clip_1', startSec: 4, durationSec: 2 }));

    const snappedPlayhead = moveClip(tl, 'clip_1', 6.08, { playheadSec: 6.0 });
    expect(snappedPlayhead.snap.didSnap).toBe(true);
    expect(snappedPlayhead.snap.snapSource).toBe('playhead');
    expect(snappedPlayhead.snap.snappedSec).toBe(6);

    const clampedZero = moveClip(tl, 'clip_1', -3.5, { snap: false });
    expect(clampedZero.snap.didSnap).toBe(false);
    expect(clampedZero.timeline.clips.find((c) => c.id === 'clip_1')?.startSec).toBe(0);
  });

  it('resolves overlaps and closes source track gap when moving across tracks in ripple mode', () => {
    let tl = makeBaseTimeline({ snapEnabled: false, rippleEnabled: true });
    tl = addClip(tl, makeClip({ id: 'v1', trackId: 'trk_video_1', startSec: 0, durationSec: 4 }));
    tl = addClip(tl, makeClip({ id: 'v2', trackId: 'trk_video_1', startSec: 4, durationSec: 4 }));
    tl = addClip(tl, makeClip({ id: 'o1', trackId: 'trk_overlay_1', startSec: 1, durationSec: 3 }));

    const { timeline: next } = moveClip(tl, 'v1', 1, {
      targetTrackId: 'trk_overlay_1',
      snap: false,
      ripple: true,
    });

    // v2 shifts left on trk_video_1 to close gap
    expect(next.clips.find((c) => c.id === 'v2')?.startSec).toBe(0);
    // o1 shifts forward on trk_overlay_1 so no overlap with v1 [1..5]
    expect(hasTrackOverlap(next, 'trk_overlay_1')).toBe(false);
    expect(hasTrackOverlap(next, 'trk_video_1')).toBe(false);
    expect(next.clips.find((c) => c.id === 'o1')?.startSec).toBe(5);
  });
});

describe('timeline-ops: trimClipStart & trimClipEnd', () => {
  it('trims clip start, updates inSec, shifts keyframes, and clamps to minimum duration and source bounds', () => {
    let tl = makeBaseTimeline();
    tl = addClip(
      tl,
      makeClip({
        id: 'clip_1',
        startSec: 2,
        durationSec: 6,
        inSec: 1,
        outSec: 7,
        keyframes: [
          { id: 'kf_1', property: 'opacity', timeOffsetSec: 2, value: 0.5, easing: 'linear' },
        ],
      }),
    );

    const trimmed = trimClipStart(tl, 'clip_1', 3.5);
    const clip = trimmed.clips[0];
    expect(clip.startSec).toBe(3.5);
    expect(clip.durationSec).toBe(4.5);
    expect(clip.inSec).toBe(2.5);
    expect(clip.keyframes[0].timeOffsetSec).toBe(0.5);

    // Extending start earlier than inSec=1 allows at most -1s shift
    const clampedEarlier = trimClipStart(tl, 'clip_1', 0);
    expect(clampedEarlier.clips[0].startSec).toBe(1);
    expect(clampedEarlier.clips[0].inSec).toBe(0);
    expect(clampedEarlier.clips[0].durationSec).toBe(7);

    // Trimming past end clamps to MIN_CLIP_DURATION_SEC
    const clampedMin = trimClipStart(tl, 'clip_1', 99);
    expect(clampedMin.clips[0].durationSec).toBe(MIN_CLIP_DURATION_SEC);
  });

  it('trims clip end with sourceDurationSec clamp and shifts downstream clips in ripple mode', () => {
    let tl = makeBaseTimeline();
    tl = addClip(
      tl,
      makeClip({
        id: 'clip_1',
        startSec: 0,
        durationSec: 5,
        inSec: 0,
        outSec: 5,
        sourceDurationSec: 8,
      }),
    );
    tl = addClip(tl, makeClip({ id: 'clip_2', startSec: 5, durationSec: 4 }));

    // Extend clip_1 beyond sourceDurationSec=8 -> clamped to 8s, clip_2 ripples to 8s
    const extended = trimClipEnd(tl, 'clip_1', 12, { ripple: true });
    expect(extended.clips.find((c) => c.id === 'clip_1')?.durationSec).toBe(8);
    expect(extended.clips.find((c) => c.id === 'clip_1')?.outSec).toBe(8);
    expect(extended.clips.find((c) => c.id === 'clip_2')?.startSec).toBe(8);
    expect(hasTrackOverlap(extended, 'trk_video_1')).toBe(false);

    // Shorten clip_1 to 3s in ripple mode -> clip_2 pulls left to 3s
    const shortened = trimClipEnd(extended, 'clip_1', 3, { ripple: true });
    expect(shortened.clips.find((c) => c.id === 'clip_1')?.durationSec).toBe(3);
    expect(shortened.clips.find((c) => c.id === 'clip_2')?.startSec).toBe(3);
    expect(hasTrackOverlap(shortened, 'trk_video_1')).toBe(false);
  });
});

describe('timeline-ops: splitClipAtPlayhead (S)', () => {
  it('splits a clip contiguously at playhead and partitions keyframes cleanly', () => {
    let tl = makeBaseTimeline();
    tl = addClip(
      tl,
      makeClip({
        id: 'clip_hero',
        startSec: 2,
        durationSec: 6,
        inSec: 1,
        outSec: 7,
        transitionIn: { type: 'fade', durationSec: 0.5, easing: 'easeOut' },
        transitionOut: { type: 'fade', durationSec: 0.5, easing: 'easeIn' },
        keyframes: [
          { id: 'kf_a', property: 'opacity', timeOffsetSec: 1, value: 0.2, easing: 'linear' },
          { id: 'kf_b', property: 'opacity', timeOffsetSec: 4, value: 1.0, easing: 'linear' },
        ],
      }),
    );

    const result = splitClipAtPlayhead(tl, 'clip_hero', 4.5);
    expect(result).not.toBeNull();
    if (!result) return;

    expect(result.leftClip.startSec).toBe(2);
    expect(result.leftClip.durationSec).toBe(2.5);
    expect(result.leftClip.inSec).toBe(1);
    expect(result.leftClip.outSec).toBe(3.5);
    expect(result.leftClip.transitionOut).toBeNull();
    expect(result.leftClip.keyframes.map((k) => k.timeOffsetSec)).toEqual([1]);

    expect(result.rightClip.startSec).toBe(4.5);
    expect(result.rightClip.durationSec).toBe(3.5);
    expect(result.rightClip.inSec).toBe(3.5);
    expect(result.rightClip.outSec).toBe(7);
    expect(result.rightClip.transitionIn).toBeNull();
    expect(result.rightClip.keyframes.map((k) => k.timeOffsetSec)).toEqual([1.5]);

    expect(getClipEndSec(result.leftClip)).toBe(result.rightClip.startSec);
    expect(hasTrackOverlap(result.timeline, 'trk_video_1')).toBe(false);
  });

  it('returns null when playhead is outside the splittable interior of the clip', () => {
    const tl = addClip(makeBaseTimeline(), makeClip({ id: 'clip_1', startSec: 2, durationSec: 4 }));

    expect(splitClipAtPlayhead(tl, 'clip_1', 1.5)).toBeNull();
    expect(splitClipAtPlayhead(tl, 'clip_1', 2.01)).toBeNull();
    expect(splitClipAtPlayhead(tl, 'clip_1', 5.99)).toBeNull();
    expect(splitClipAtPlayhead(tl, 'clip_1', 6.5)).toBeNull();
  });
});

describe('timeline-ops: deleteClip (Del) & ripple mode', () => {
  it('deletes clip with gap when ripple=false and closes gap without overlaps when ripple=true', () => {
    let tl = makeBaseTimeline();
    tl = addClip(tl, makeClip({ id: 'c1', startSec: 0, durationSec: 3 }));
    tl = addClip(tl, makeClip({ id: 'c2', startSec: 3, durationSec: 4 }));
    tl = addClip(tl, makeClip({ id: 'c3', startSec: 7, durationSec: 2 }));
    tl = addClip(tl, makeClip({ id: 'o1', trackId: 'trk_overlay_1', startSec: 5, durationSec: 2 }));

    const standardDel = deleteClip(tl, 'c2', { ripple: false });
    expect(standardDel.clips.find((c) => c.id === 'c3')?.startSec).toBe(7);

    const rippleDel = deleteClip(tl, 'c2', { ripple: true });
    expect(rippleDel.clips.map((c) => c.id)).not.toContain('c2');
    expect(rippleDel.clips.find((c) => c.id === 'c1')?.startSec).toBe(0);
    expect(rippleDel.clips.find((c) => c.id === 'c3')?.startSec).toBe(3);
    // Other tracks remain unaffected
    expect(rippleDel.clips.find((c) => c.id === 'o1')?.startSec).toBe(5);
    expect(hasTrackOverlap(rippleDel, 'trk_video_1')).toBe(false);
  });
});

describe('timeline-ops: keyframes & interpolation', () => {
  it('upserts, removes, and interpolates position, scale, and opacity across easing curves', () => {
    let tl = addClip(makeBaseTimeline(), makeClip({ id: 'c1', startSec: 1, durationSec: 4 }));

    const kfPos0: ClipKeyframe = {
      id: 'kf_pos_0',
      property: 'position',
      timeOffsetSec: 0,
      value: { x: 0, y: 100 },
      easing: 'linear',
    };
    const kfPos1: ClipKeyframe = {
      id: 'kf_pos_1',
      property: 'position',
      timeOffsetSec: 2,
      value: { x: 200, y: 0 },
      easing: 'linear',
    };
    const kfScale0: ClipKeyframe = {
      id: 'kf_sc_0',
      property: 'scale',
      timeOffsetSec: 0,
      value: { x: 0.5, y: 0.5 },
      easing: 'easeOut',
    };
    const kfScale1: ClipKeyframe = {
      id: 'kf_sc_1',
      property: 'scale',
      timeOffsetSec: 2,
      value: { x: 1.5, y: 1.5 },
      easing: 'linear',
    };
    const kfOp0: ClipKeyframe = {
      id: 'kf_op_0',
      property: 'opacity',
      timeOffsetSec: 0,
      value: 0,
      easing: 'cubicBezier',
      bezier: [0.22, 1, 0.36, 1],
    };
    const kfOp1: ClipKeyframe = {
      id: 'kf_op_1',
      property: 'opacity',
      timeOffsetSec: 2,
      value: 1,
      easing: 'linear',
    };

    tl = upsertKeyframe(tl, 'c1', kfPos0);
    tl = upsertKeyframe(tl, 'c1', kfPos1);
    tl = upsertKeyframe(tl, 'c1', kfScale0);
    tl = upsertKeyframe(tl, 'c1', kfScale1);
    tl = upsertKeyframe(tl, 'c1', kfOp0);
    tl = upsertKeyframe(tl, 'c1', kfOp1);

    const clip = tl.clips[0];
    const mid = interpolateClipKeyframes(clip, 1);

    // Linear midpoint for position
    expect(mid.position.x).toBeCloseTo(100, 5);
    expect(mid.position.y).toBeCloseTo(50, 5);
    // EaseOut at t=0.5 => 1 - 0.5^2 = 0.75 -> 0.5 + (1.5 - 0.5) * 0.75 = 1.25
    expect(mid.scale.x).toBeCloseTo(1.25, 5);
    expect(mid.scale.y).toBeCloseTo(1.25, 5);
    // Cubic bezier (0.22, 1, 0.36, 1) rises fast -> > 0.7 at t=0.5
    expect(mid.opacity).toBeGreaterThan(0.7);
    expect(mid.opacity).toBeLessThan(1.0);

    // Global timeline evaluation returns null outside [1, 5)
    expect(evaluateClipAtTimelineTime(clip, 0.5)).toBeNull();
    expect(evaluateClipAtTimelineTime(clip, 5.0)).toBeNull();
    const atGlobalMid = evaluateClipAtTimelineTime(clip, 2.0);
    expect(atGlobalMid?.position.x).toBeCloseTo(100, 5);

    // Removing keyframe reverts to remaining keyframe / transform fallback
    const removed = removeKeyframe(tl, 'c1', 'kf_pos_0');
    expect(removed.clips[0].keyframes.some((k) => k.id === 'kf_pos_0')).toBe(false);
    expect(evaluateEasing(0.5, 'easeInOut')).toBeCloseTo(0.5, 5);
  });
});

describe('timeline-ops: SRT import / export helpers', () => {
  it('round-trips multi-line UTF-8 SRT captions with millisecond precision', () => {
    const rawSrt = [
      '\uFEFF1',
      '00:00:00,200 --> 00:00:02,900',
      'Domios Video Studio:',
      'deterministic films from real apps.',
      '',
      '2',
      '00:01:05,050 --> 00:01:08,750',
      'Export <25 MB MP4 with burned captions.',
    ].join('\r\n');

    const cues = parseSrtToCues(rawSrt, 'en');
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({
      id: 'en_1',
      startSec: 0.2,
      endSec: 2.9,
      text: 'Domios Video Studio:\ndeterministic films from real apps.',
    });
    expect(cues[1].startSec).toBe(65.05);
    expect(cues[1].endSec).toBe(68.75);

    const serialized = serializeCuesToSrt(cues);
    const reparsed = parseSrtToCues(serialized, 'en');
    expect(reparsed).toEqual(cues);
    expect(formatSrtTimestamp(3661.007)).toBe('01:01:01,007');
    expect(parseSrtTimestamp('01:01:01,007')).toBe(3661.007);
  });
});

describe('timeline-ops: bounded undo/redo history stack', () => {
  it('restores exact snapshots on undo/redo, clears redo on new edit, and bounds maxSize', () => {
    const t0 = makeBaseTimeline();
    const t1 = addClip(t0, makeClip({ id: 'c1', startSec: 0, durationSec: 6 }));
    const splitRes = splitClipAtPlayhead(t1, 'c1', 3);
    expect(splitRes).not.toBeNull();
    const t2 = splitRes!.timeline;
    const t3 = deleteClip(t2, 'c1_part2', { ripple: true });

    let hist = createHistory(t0, 2);
    expect(canUndo(hist)).toBe(false);
    expect(canRedo(hist)).toBe(false);

    hist = pushHistory(hist, t1);
    hist = pushHistory(hist, t2);
    hist = pushHistory(hist, t3);

    // maxSize=2 keeps only [t1, t2] in past, dropping t0
    expect(hist.past).toHaveLength(2);
    expect(hist.present).toBe(t3);
    expect(canUndo(hist)).toBe(true);

    hist = undoHistory(hist);
    expect(hist.present).toEqual(t2);
    expect(canRedo(hist)).toBe(true);

    hist = undoHistory(hist);
    expect(hist.present).toEqual(t1);

    hist = redoHistory(hist);
    expect(hist.present).toEqual(t2);

    // Pushing a new state clears redo branch
    const tAlt = addClip(t2, makeClip({ id: 'c_alt', startSec: 6, durationSec: 2 }));
    hist = pushHistory(hist, tAlt);
    expect(canRedo(hist)).toBe(false);
    expect(hist.present).toBe(tAlt);
  });
});

describe('timeline-ops: clip status preservation & setClipStatus', () => {
  it('preserves ClipStatus across move, trim, and split operations and clears cleanly via setClipStatus', () => {
    let tl = makeBaseTimeline();
    tl = addClip(
      tl,
      makeClip({ id: 'c_status', startSec: 0, durationSec: 8, status: 'in_progress' }),
    );
    expect(tl.clips[0].status).toBe('in_progress');

    const moved = moveClip(tl, 'c_status', 2, { snap: false }).timeline;
    expect(moved.clips[0].status).toBe('in_progress');

    const trimmedStart = trimClipStart(moved, 'c_status', 3);
    expect(trimmedStart.clips[0].status).toBe('in_progress');

    const trimmedEnd = trimClipEnd(trimmedStart, 'c_status', 9);
    expect(trimmedEnd.clips[0].status).toBe('in_progress');

    const reviewed = setClipStatus(trimmedEnd, 'c_status', 'in_review');
    expect(reviewed.clips[0].status).toBe('in_review');

    const split = splitClipAtPlayhead(reviewed, 'c_status', 6);
    expect(split).not.toBeNull();
    expect(split!.leftClip.status).toBe('in_review');
    expect(split!.rightClip.status).toBe('in_review');

    const done = setClipStatus(split!.timeline, 'c_status', 'done');
    expect(done.clips.find((c) => c.id === 'c_status')?.status).toBe('done');

    const cleared = setClipStatus(done, 'c_status', null);
    expect(cleared.clips.find((c) => c.id === 'c_status')?.status).toBeUndefined();
    expect('status' in cleared.clips.find((c) => c.id === 'c_status')!).toBe(false);
  });
});

describe('shared schema, open handles & mesh-safe API URLs', () => {
  it('validates ProjectState, strips legacy productionBoard, supports 4:5 & ClipStatus, 3 open handles, and relative ./api URLs', () => {
    const empty = createEmptyProjectState({
      slug: 'launch-film',
      title: 'Domios Launch Film',
      nowIso: '2026-12-01T10:00:00.000Z',
    });
    expect(ProjectStateSchema.parse(empty).metadata.slug).toBe('launch-film');

    // Instagram Feed 4:5 (1080x1350) aspect ratio & export preset normalization
    expect(AspectRatioSchema.parse('4:5')).toBe('4:5');
    const feedProject = createEmptyProjectState({
      slug: 'ig-feed-cut',
      title: 'Instagram 4:5 Cut',
      aspectRatio: '4:5',
      nowIso: '2026-12-01T10:00:00.000Z',
    });
    expect(feedProject.metadata.canvas.aspectRatio).toBe('4:5');
    expect(feedProject.metadata.canvas.width).toBe(1080);
    expect(feedProject.metadata.canvas.height).toBe(1350);
    expect(feedProject.captions.tracks[0].burnInStyle.marginV4x5).toBe(110);

    expect(ExportPresetSchema.parse('instagram_4x5_feed')).toBe('instagram_4x5_feed');
    expect(ExportPresetSchema.parse('4x5-feed')).toBe('instagram_4x5_feed');
    expect(ExportPresetSchema.parse('feed_4x5')).toBe('instagram_4x5_feed');

    // ClipStatus schema & patch validation
    expect(ClipStatusSchema.parse('in_progress')).toBe('in_progress');
    expect(ClipStatusSchema.parse('in_review')).toBe('in_review');
    expect(ClipStatusSchema.parse('done')).toBe('done');
    expect(ClipStatusSchema.safeParse('blocked').success).toBe(false);
    expect(ClipStatusPatchSchema.parse({ status: 'in_review' }).status).toBe('in_review');
    expect(ClipStatusPatchSchema.parse({ status: null }).status).toBeNull();

    // Backward-compatible parsing of legacy project.json with productionBoard + ADR aliases
    const legacyCompat = ProjectStateSchema.parse({
      ...empty,
      mediaBin: [
        {
          id: 'med_scene_1',
          kind: 'html-webgl-scene',
          name: 'Hero Orbit',
          relPath: 'scenes/hero/index.html',
          addedAt: '2026-12-01T10:00:00.000Z',
        },
      ],
      timeline: {
        ...empty.timeline,
        tracks: [
          { id: 't1', kind: 'scene', name: 'Scenes', order: 0 },
          { id: 't2', kind: 'text', name: 'Captions', order: 1 },
        ],
        clips: [
          makeClip({ id: 'clip_1', trackId: 't1', status: 'in_review' }),
        ],
      },
      productionBoard: {
        scriptVersion: 'v1.0-draft',
        cards: [{ id: 'shot-1', title: 'Opening Shot', column: 'built', assignee: 'scene_builder' }],
      },
    });
    expect(legacyCompat.mediaBin[0].kind).toBe('html_scene');
    expect(legacyCompat.timeline.tracks[0].kind).toBe('scene3d');
    expect(legacyCompat.timeline.tracks[1].kind).toBe('caption');
    expect(legacyCompat.timeline.clips[0].status).toBe('in_review');
    expect('productionBoard' in legacyCompat).toBe(false);

    // All 5 open handles declared (board_update remains removed)
    expect(OPEN_HANDLE_NAMES).toEqual([
      'render_progress',
      'scene_register',
      'timeline_sync',
      'region_feedback',
      'generation',
    ]);
    expect(
      OpenHandlePayloadSchema.safeParse({
        handle: 'board_update',
        payload: { projectSlug: 'launch-film', op: 'upsert_card' },
      }).success,
    ).toBe(false);
    expect(
      validateOpenHandlePayload('region_feedback', {
        projectSlug: 'launch-film',
        action: 'create',
        timeSec: 4.5,
        text: 'Brighten title contrast',
      }).handle,
    ).toBe('region_feedback');
    expect(
      validateOpenHandlePayload('generation', {
        projectSlug: 'launch-film',
        action: 'update',
        clipId: 'clip_gen_1',
        progress: 45,
      }).handle,
    ).toBe('generation');

    expect(
      validateOpenHandlePayload('render_progress', {
        projectSlug: 'launch-film',
        jobId: 'exp_01',
        preset: 'instagram_4x5_feed',
        status: 'encoding',
        progress: 0.5,
        etaSec: 12,
      }).handle,
    ).toBe('render_progress');

    expect(
      validateOpenHandlePayload('scene_register', {
        projectSlug: 'launch-film',
        scene: {
          id: 'hero-orbit',
          name: 'Hero 3D Orbit',
          kind: 'webgl-three-scene',
          entry: 'scenes/hero-orbit/index.html',
          durationSec: 8.5,
          fps: 30,
          supportsAspectRatios: ['16:9', '9:16', '4:5'],
        },
      }).handle,
    ).toBe('scene_register');

    expect(
      validateOpenHandlePayload('timeline_sync', {
        projectSlug: 'launch-film',
        op: 'seek',
        timeSec: 12.5,
      }).handle,
    ).toBe('timeline_sync');

    expect(
      validateOpenHandlePayload('timeline_sync', {
        projectSlug: 'launch-film',
        op: 'set_clip_status',
        clipId: 'clip_1',
        status: 'done',
      }).handle,
    ).toBe('timeline_sync');

    expect(
      validateOpenHandlePayload('timeline_sync', {
        projectSlug: 'launch-film',
        op: 'set_clip_status',
        clipId: 'clip_1',
        status: null,
      }).handle,
    ).toBe('timeline_sync');

    expect(
      OpenHandlePayloadSchema.safeParse({
        handle: 'timeline_sync',
        payload: {
          projectSlug: 'launch-film',
          op: 'set_clip_status',
          clipId: 'clip_1',
          status: 'invalid_state',
        },
      }).success,
    ).toBe(false);

    // Verify strictly relative mesh-safe URLs
    expect(apiUrl('/projects/launch-film')).toBe('./api/projects/launch-film');
    expect(API_ROUTES.events()).toBe('./api/events');
    expect(API_ROUTES.mediaStream('launch-film', 'm1')).toBe(
      './api/projects/launch-film/media/m1/stream',
    );
    expect(API_ROUTES.clipStatus('launch-film', 'clip_1')).toBe(
      './api/projects/launch-film/clips/clip_1/status',
    );
    expect(API_ROUTES.config()).toBe('./api/config');
    expect(API_ROUTES.engines()).toBe('./api/engines');
    expect(API_ROUTES.projectExportsBatch('launch-film')).toBe('./api/projects/launch-film/exports/batch');
  });
});

describe('M7: music ducking keyframes, beat snapping, per-aspect framing, FPS rules & generalized schemas', () => {
  it('generates -12 dB (0.251) volume ducking keyframes with 200ms attack and 500ms release', () => {
    const musicClip = makeClip({ id: 'music_1', startSec: 0, durationSec: 12, volume: 1 });
    const kfs = generateMusicDuckingKeyframes(musicClip, [
      { startSec: 2.0, endSec: 4.0 },
      { startSec: 7.0, endSec: 8.5 },
    ]);

    expect(kfs).toHaveLength(8);
    expect(kfs.map((k) => [k.timeOffsetSec, k.value])).toEqual([
      [1.8, 1],
      [2.0, 0.251],
      [4.0, 0.251],
      [4.5, 1],
      [6.8, 1],
      [7.0, 0.251],
      [8.5, 0.251],
      [9.0, 1],
    ]);

    // Verify interpolation matches preview == export
    const withDuck: TimelineClip = { ...musicClip, keyframes: kfs };
    expect(interpolateClipKeyframes(withDuck, 1.0).volume).toBeCloseTo(1, 3);
    expect(interpolateClipKeyframes(withDuck, 3.0).volume).toBeCloseTo(0.251, 3);
    expect(interpolateClipKeyframes(withDuck, 4.25).volume).toBeCloseTo((0.251 + 1) / 2, 2);
    expect(interpolateClipKeyframes(withDuck, 5.5).volume).toBeCloseTo(1, 3);

    // Adjacent intervals within attack+release merge cleanly without pumping
    const merged = generateMusicDuckingKeyframes(musicClip, [
      { startSec: 2.0, endSec: 3.0 },
      { startSec: 3.4, endSec: 5.0 },
    ]);
    expect(merged).toHaveLength(4);
    expect(merged[1].timeOffsetSec).toBe(2.0);
    expect(merged[2].timeOffsetSec).toBe(5.0);
  });

  it('snaps clips to beat_grid.json beat points', () => {
    const beatTimes = extractBeatTimesSec({
      bpm: 120,
      fps: 24,
      beats: [0, 12, 24, { frame: 48 }, { timeSec: 3.5 }],
    });
    expect(beatTimes).toEqual([0, 0.5, 1, 2, 3.5]);

    const tl = makeBaseTimeline({ snapEnabled: true, snapThresholdSec: 0.15 });
    const snap = computeMagneticSnap(tl, 1.93, 2, { beatTimesSec: beatTimes });
    expect(snap.didSnap).toBe(true);
    expect(snap.snapSource).toBe('beat');
    expect(snap.snappedSec).toBe(2);
  });

  it('computes per-aspect framing crop rects with center-crop default and pan/zoom support', () => {
    // 1920x1080 -> 1080x1350 center-crop default
    const center = computeAspectFramingCrop(1920, 1080, 1080, 1350);
    expect(center.scaledHeight).toBe(1350);
    expect(center.scaledWidth).toBe(2400);
    expect(center.cropX).toBe(660);
    expect(center.cropY).toBe(0);

    // Pan left (-1) and right (+1) with 1.5x zoom
    const panRight = computeAspectFramingCrop(1920, 1080, 1080, 1350, { x: 1, y: 0, scale: 1.5 });
    expect(panRight.scaledWidth).toBe(3600);
    expect(panRight.cropX).toBe(3600 - 1080);
  });

  it('enforces 24/30/60 project FPS integer-ratio export down-conversion rules', () => {
    expect(validateExportFps(60, 60).ok).toBe(true);
    expect(validateExportFps(60, 30).ok).toBe(true);
    expect(validateExportFps(60, 30).ratio).toBe(2);
    expect(validateExportFps(30, 30).ok).toBe(true);
    expect(validateExportFps(24, 24).ok).toBe(true);

    // Non-integer down-conversions refused with 1 clear sentence
    const bad60to24 = validateExportFps(60, 24);
    expect(bad60to24.ok).toBe(false);
    expect(bad60to24.error).toMatch(/integer ratio/i);

    const bad30to24 = validateExportFps(30, 24);
    expect(bad30to24.ok).toBe(false);
    expect(bad30to24.error).toMatch(/integer ratio/i);

    // Up-conversion refused
    expect(validateExportFps(24, 60).ok).toBe(false);
  });

  it('validates generalized schemas: original_reference, waiting_for_node, presets, safe zones, StudioConfig & EngineAdapterManifest', () => {
    expect(ClipRefRoleSchema.parse('original_reference')).toBe('original_reference');
    expect(GenerationStatusSchema.parse('waiting_for_node')).toBe('waiting_for_node');
    expect(ExportPresetSchema.parse('youtube_16x9_4k')).toBe('youtube_16x9_4k');
    expect(ExportPresetSchema.parse('threads')).toBe('threads_9x16');
    expect(ExportPresetSchema.parse('reply_4x5')).toBe('instagram_4x5_feed');
    expect(ExportPresetSchema.parse('reels_9x16')).toBe('short_9x16_cut');

    expect(DESTINATION_SAFE_ZONES.threads_9x16.innerRect?.y).toBe(285);
    expect(DESTINATION_SAFE_ZONES.threads_9x16.innerRect?.height).toBe(1350);
    expect(DESTINATION_SAFE_ZONES.instagram_4x5_feed.targetLufs).toBe(-16);
    expect(DESTINATION_SAFE_ZONES.hero_16x9_master.targetLufs).toBe(-14);

    const cfg = StudioConfigSchema.parse({});
    expect(cfg.project.defaultFps).toBe(30);
    expect(cfg.project.sequenceIndexBase).toBe(1);
    expect(cfg.project.keyframeIndexBase).toBe(0);

    const manifest = EngineAdapterManifestSchema.parse({
      id: 'synth-custom',
      name: 'Synthetic Custom Engine',
      version: '0.1.0',
      inputs: [{ id: 'ref', kind: 'reference_image', role: 'original_reference', required: true }],
      parameters: [{ id: 'strength', type: 'number', default: 0.75, min: 0, max: 1 }],
      outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
      capabilities: { progress: true, eta: true, thumbnail: false, cancel: true },
      transport: { kind: 'http-job-queue', submitPath: '/jobs' },
    });
    expect(manifest.id).toBe('synth-custom');
  });
});
