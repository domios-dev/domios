import crypto from 'node:crypto';
import {
  AppLinkSchema,
  HttpError,
  TimelineClipSchema,
  generateUlid,
} from '../projects.mjs';
import {
  applyAudioRelinkToDraft,
  readAudioLinkContract,
  upsertAppLinkMediaAsset,
} from '../audio-link.mjs';
import {
  roundSec,
  formatTrackNotFoundError,
  assertNoSecretsInOpPayload,
  findClip,
  assertSlotSpeedLock,
  computeDuckingKeyframesForClip,
} from './support.mjs';
import { isFreezableMediaKind, isMatteMediaKind } from '../exporter/matte-freeze.mjs';

function assertClipMatteAndFreeze(draft, clip) {
  if (clip.matteMediaId !== undefined) {
    const matte = draft.mediaBin.find((m) => m.id === clip.matteMediaId);
    if (!isMatteMediaKind(matte)) {
      throw new HttpError(
        400,
        `Matte media '${clip.matteMediaId}' for clip '${clip.id}' must be an image or video asset in the media bin`,
        'invalid_matte_media',
      );
    }
  }
  if (clip.freezeFrameSec !== undefined) {
    const source = clip.mediaId ? draft.mediaBin.find((m) => m.id === clip.mediaId) : null;
    if (!isFreezableMediaKind(source)) {
      throw new HttpError(400, `freezeFrameSec on clip '${clip.id}' requires a video source`, 'invalid_freeze_frame');
    }
    if (source.durationSec && clip.freezeFrameSec >= source.durationSec) {
      throw new HttpError(
        400,
        `freezeFrameSec ${clip.freezeFrameSec} is past the end of '${source.id}' (${source.durationSec}s)`,
        'invalid_freeze_frame',
      );
    }
  }
}

export async function applyClipAndAudioOp(draft, op, options, result) {
  const { actor, nowIso, nowMs, workspaceDir, libraries } = options;
  const { inverseOps, addedClipIds, updatedClipIds, removedClipIds, changedFields } = result;
  switch (op.op) {
    case 'add_clip': {
      const base = op.clip ? structuredClone(op.clip) : {};
      assertNoSecretsInOpPayload(op.sceneProps ?? base.sceneProps, 'sceneProps');
      const trackId = op.trackId ?? base.trackId ?? draft.timeline.tracks[0]?.id ?? 'trk_video_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }
      const id = op.id ?? base.id ?? `clip_${crypto.randomBytes(4).toString('hex')}`;
      if (draft.timeline.clips.some((c) => c.id === id)) {
        throw new HttpError(409, `Clip '${id}' already exists`, 'clip_exists');
      }
      const trackClips = draft.timeline.clips.filter((c) => c.trackId === trackId);
      const defaultStart = trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0);
      const startSec = roundSec(op.startSec ?? base.startSec ?? defaultStart);
      const durationSec = roundSec(op.durationSec ?? base.durationSec ?? 4);
      const inSec = roundSec(op.inSec ?? base.inSec ?? 0);
      const outSec = roundSec(op.outSec ?? base.outSec ?? inSec + durationSec);

      const newClip = TimelineClipSchema.parse({
        ...base,
        id,
        trackId,
        mediaId: op.mediaId !== undefined ? op.mediaId : (base.mediaId ?? null),
        name: op.name ?? base.name ?? id,
        startSec,
        durationSec,
        inSec,
        outSec,
        playbackRate: op.playbackRate ?? base.playbackRate ?? 1,
        volume: op.volume ?? base.volume ?? 1,
        muted: op.muted ?? base.muted ?? false,
        status: op.status ?? base.status,
        blendMode: op.blendMode ?? base.blendMode,
        sceneProps: op.sceneProps ?? base.sceneProps,
        textContent: op.textContent ?? base.textContent,
        matteMediaId: op.matteMediaId ?? base.matteMediaId,
        matteMode: op.matteMode ?? base.matteMode,
        freezeFrameSec: op.freezeFrameSec ?? base.freezeFrameSec,
        createdBy: actor,
        updatedBy: actor,
      });

      assertSlotSpeedLock(newClip, { playbackRate: newClip.playbackRate, opName: 'add_clip' });
      assertClipMatteAndFreeze(draft, newClip);

      if (op.ripple) {
        const downstream = draft.timeline.clips.filter(
          (c) => c.trackId === trackId && c.startSec >= startSec - 1e-4,
        );
        for (const c of downstream) {
          const prevC = structuredClone(c);
          c.startSec = roundSec(c.startSec + durationSec);
          c.updatedBy = actor;
          updatedClipIds.push(c.id);
          inverseOps.push({ op: 'restore_clip', clip: prevC });
        }
      }

      draft.timeline.clips.push(newClip);
      addedClipIds.push(id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'remove_clip', clipId: id });
      result.customSummary = `Added clip "${newClip.name}" at ${startSec}s${op.ripple ? ' (ripple)' : ''}`;
      break;
    }

    case 'move_clip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const prevTrackId = clip.trackId;
      const prevStart = clip.startSec;
      const dur = clip.durationSec;
      const nextTrackId = op.trackId ?? clip.trackId;
      const nextStart = roundSec(op.startSec);
      if (!draft.timeline.tracks.some((t) => t.id === nextTrackId)) {
        throw formatTrackNotFoundError(draft, nextTrackId);
      }

      if (op.ripple) {
        if (nextTrackId === prevTrackId) {
          if (nextStart < prevStart - 1e-4) {
            // Moving earlier on same track: push clips in [nextStart, prevStart) right by +dur
            const toShift = draft.timeline.clips.filter(
              (c) =>
                c.id !== clip.id &&
                c.trackId === nextTrackId &&
                c.startSec >= nextStart - 1e-4 &&
                c.startSec < prevStart - 1e-4,
            );
            for (const c of toShift) {
              const prevC = structuredClone(c);
              c.startSec = roundSec(c.startSec + dur);
              c.updatedBy = actor;
              updatedClipIds.push(c.id);
              inverseOps.push({ op: 'restore_clip', clip: prevC });
            }
          } else if (nextStart > prevStart + 1e-4) {
            // Moving later on same track: push clips at/overlapping destination right without breaking durations
            const toShift = draft.timeline.clips.filter(
              (c) =>
                c.id !== clip.id &&
                c.trackId === nextTrackId &&
                c.startSec + c.durationSec > nextStart + 1e-4 &&
                c.startSec >= nextStart - 1e-4,
            );
            if (toShift.length > 0) {
              const minStart = Math.min(...toShift.map((c) => c.startSec));
              const shiftBy = roundSec(Math.max(dur, nextStart + dur - minStart));
              for (const c of toShift) {
                const prevC = structuredClone(c);
                c.startSec = roundSec(c.startSec + shiftBy);
                c.updatedBy = actor;
                updatedClipIds.push(c.id);
                inverseOps.push({ op: 'restore_clip', clip: prevC });
              }
            }
          }
        } else {
          // Cross-track ripple: close gap on source track, open gap on target track
          const sourceDownstream = draft.timeline.clips.filter(
            (c) => c.id !== clip.id && c.trackId === prevTrackId && c.startSec >= prevStart + dur - 1e-4,
          );
          for (const c of sourceDownstream) {
            const prevC = structuredClone(c);
            c.startSec = roundSec(Math.max(0, c.startSec - dur));
            c.updatedBy = actor;
            updatedClipIds.push(c.id);
            inverseOps.push({ op: 'restore_clip', clip: prevC });
          }
          const targetDownstream = draft.timeline.clips.filter(
            (c) => c.id !== clip.id && c.trackId === nextTrackId && c.startSec >= nextStart - 1e-4,
          );
          for (const c of targetDownstream) {
            const prevC = structuredClone(c);
            c.startSec = roundSec(c.startSec + dur);
            c.updatedBy = actor;
            updatedClipIds.push(c.id);
            inverseOps.push({ op: 'restore_clip', clip: prevC });
          }
        }
      }

      clip.startSec = nextStart;
      clip.trackId = nextTrackId;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      result.customSummary = `Moved "${clip.name}" to ${nextStart}s${op.ripple ? ' (ripple)' : ''}`;
      break;
    }

    case 'trim_clip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      assertSlotSpeedLock(clip, { playbackRate: op.playbackRate, opName: 'trim_clip' });
      const rate = op.playbackRate ?? clip.playbackRate ?? 1;
      let nextStart = clip.startSec;
      let nextDuration = clip.durationSec;
      let nextIn = clip.inSec;
      let nextOut = clip.outSec;

      if (op.startSec !== undefined) {
        const delta = op.startSec - clip.startSec;
        nextStart = roundSec(Math.max(0, op.startSec));
        nextDuration = roundSec(Math.max(0.05, clip.durationSec - delta));
        nextIn = roundSec(Math.max(0, clip.inSec + delta * rate));
      }
      if (op.endSec !== undefined) {
        nextDuration = roundSec(Math.max(0.05, op.endSec - nextStart));
        nextOut = roundSec(nextIn + nextDuration * rate);
      }
      if (op.durationSec !== undefined) {
        nextDuration = roundSec(Math.max(0.05, op.durationSec));
        nextOut = roundSec(nextIn + nextDuration * rate);
      }
      if (op.inSec !== undefined) {
        nextIn = roundSec(Math.max(0, op.inSec));
      }
      if (op.outSec !== undefined) {
        nextOut = roundSec(Math.max(nextIn + 0.05, op.outSec));
        if (op.durationSec === undefined && op.endSec === undefined) {
          nextDuration = roundSec(Math.max(0.05, (nextOut - nextIn) / rate));
        }
      }
      if (nextOut <= nextIn) {
        nextOut = roundSec(nextIn + nextDuration * rate);
      }

      assertSlotSpeedLock(clip, {
        playbackRate: rate,
        nextDuration,
        nextIn,
        nextOut,
        opName: 'trim_clip',
      });

      clip.startSec = nextStart;
      clip.durationSec = nextDuration;
      clip.inSec = nextIn;
      clip.outSec = nextOut;
      if (op.playbackRate !== undefined) clip.playbackRate = op.playbackRate;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'update_clip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      assertSlotSpeedLock(clip, { playbackRate: op.playbackRate, opName: 'update_clip' });

      const nextRate = op.playbackRate ?? clip.playbackRate ?? 1;
      const nextStart = op.startSec !== undefined ? roundSec(op.startSec) : clip.startSec;
      const nextIn = op.inSec !== undefined ? roundSec(op.inSec) : clip.inSec;
      const nextDuration = op.durationSec !== undefined ? roundSec(op.durationSec) : clip.durationSec;
      const nextOut =
        op.outSec !== undefined
          ? roundSec(op.outSec)
          : op.durationSec !== undefined || op.inSec !== undefined || op.playbackRate !== undefined
            ? roundSec(nextIn + nextDuration * nextRate)
            : clip.outSec;

      assertSlotSpeedLock(clip, {
        playbackRate: nextRate,
        nextDuration,
        nextIn,
        nextOut,
        opName: 'update_clip',
      });

      if (op.mediaId !== undefined) {
        if (!draft.mediaBin.some((m) => m.id === op.mediaId)) {
          throw new HttpError(400, `Media '${op.mediaId}' not found in media bin`, 'media_not_found');
        }
        clip.mediaId = op.mediaId;
      }
      if (op.name !== undefined) clip.name = op.name;
      clip.startSec = nextStart;
      clip.durationSec = nextDuration;
      clip.inSec = nextIn;
      clip.outSec = nextOut;
      clip.playbackRate = nextRate;
      if (op.volume !== undefined) clip.volume = op.volume;
      if (op.muted !== undefined) clip.muted = op.muted;
      if (op.status !== undefined) clip.status = op.status;
      if (op.matteMediaId === null) {
        delete clip.matteMediaId;
        delete clip.matteMode;
      } else if (op.matteMediaId !== undefined) clip.matteMediaId = op.matteMediaId;
      if (op.matteMode !== undefined) clip.matteMode = op.matteMode;
      if (op.freezeFrameSec === null) delete clip.freezeFrameSec;
      else if (op.freezeFrameSec !== undefined) clip.freezeFrameSec = op.freezeFrameSec;
      assertClipMatteAndFreeze(draft, clip);
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_speed': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      assertSlotSpeedLock(clip, { playbackRate: op.playbackRate, opName: 'set_speed' });
      clip.playbackRate = op.playbackRate;
      clip.outSec = roundSec(clip.inSec + clip.durationSec * op.playbackRate);
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'split_clip': {
      const { idx, clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const offset = roundSec(op.atSec - clip.startSec);
      if (offset <= 0.05 || offset >= clip.durationSec - 0.05) {
        throw new HttpError(400, 'Split point atSec must fall strictly inside clip bounds', 'invalid_split');
      }
      const rate = clip.playbackRate || 1;
      const splitSource = roundSec(clip.inSec + offset * rate);
      const rightId = op.rightClipId ?? `${clip.id}_b_${crypto.randomBytes(3).toString('hex')}`;
      if (draft.timeline.clips.some((c) => c.id === rightId)) {
        throw new HttpError(409, `Right split clip '${rightId}' already exists`, 'clip_exists');
      }
      const leftClip = {
        ...structuredClone(clip),
        durationSec: offset,
        outSec: splitSource,
        transitionOut: null,
        updatedBy: actor,
      };
      const rightClip = {
        ...structuredClone(clip),
        id: rightId,
        startSec: roundSec(op.atSec),
        durationSec: roundSec(clip.durationSec - offset),
        inSec: splitSource,
        outSec: clip.outSec,
        transitionIn: null,
        createdBy: actor,
        updatedBy: actor,
      };
      draft.timeline.clips.splice(idx, 1, leftClip, rightClip);
      updatedClipIds.push(clip.id);
      addedClipIds.push(rightId);
      changedFields.push('timeline.clips');
      inverseOps.push(
        { op: 'remove_clip', clipId: rightId },
        { op: 'restore_clip', clip: prevClip },
      );
      break;
    }

    case 'remove_clip': {
      const { idx, clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      draft.timeline.clips.splice(idx, 1);
      if (op.ripple) {
        const downstream = draft.timeline.clips.filter(
          (c) => c.trackId === clip.trackId && c.startSec >= clip.startSec + clip.durationSec - 1e-4,
        );
        for (const c of downstream) {
          const prevC = structuredClone(c);
          c.startSec = roundSec(Math.max(0, c.startSec - clip.durationSec));
          c.updatedBy = actor;
          updatedClipIds.push(c.id);
          inverseOps.push({ op: 'restore_clip', clip: prevC });
        }
      }
      if (Array.isArray(draft.generationQueue)) {
        draft.generationQueue = draft.generationQueue.filter(
          (id) => id !== clip.id && id !== clip.generation?.id,
        );
      }
      // M14: Prune dangling blendRegions referencing the removed clip
      const removedRegions = [];
      if (Array.isArray(draft.blendRegions)) {
        draft.blendRegions = draft.blendRegions.filter((r) => {
          const dangling = r.upperClipId === clip.id || r.lowerClipId === clip.id;
          if (dangling) removedRegions.push(structuredClone(r));
          return !dangling;
        });
        if (removedRegions.length > 0) {
          changedFields.push('blendRegions');
        }
      }
      // Prune dangling unified effectRegions referencing the removed clip
      const removedEffectRegions = [];
      if (Array.isArray(draft.timeline.effectRegions)) {
        draft.timeline.effectRegions = draft.timeline.effectRegions.filter((r) => {
          const dangling = r.upperClipId === clip.id || r.lowerClipId === clip.id;
          if (dangling) removedEffectRegions.push(structuredClone(r));
          return !dangling;
        });
        if (removedEffectRegions.length > 0) {
          changedFields.push('timeline.effectRegions');
        }
      }
      removedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      for (const r of removedRegions) {
        inverseOps.push({
          op: 'set_blend_region',
          id: r.id,
          upperClipId: r.upperClipId,
          lowerClipId: r.lowerClipId,
          duration: r.duration,
          curve: r.curve,
          align: r.align,
          generatedKeyIds: r.generatedKeyIds,
        });
      }
      for (const er of removedEffectRegions) {
        inverseOps.push({
          op: 'add_effect_region',
          id: er.id,
          kind: er.kind,
          upperClipId: er.upperClipId,
          lowerClipId: er.lowerClipId,
          startSec: er.startSec,
          endSec: er.endSec,
          label: er.label,
          params: er.params,
          declaredParams: er.declaredParams,
        });
      }
      result.customSummary = `Removed clip "${clip.name}"${op.ripple ? ' (ripple)' : ''}`;
      break;
    }

    case 'swap_clips': {
      if (op.clipIdA === op.clipIdB) {
        throw new HttpError(400, 'swap_clips requires two distinct clip IDs', 'validation_error');
      }
      const { clip: clipA } = findClip(draft, op.clipIdA);
      const { clip: clipB } = findClip(draft, op.clipIdB);
      const prevA = structuredClone(clipA);
      const prevB = structuredClone(clipB);

      // Speed lock is automatically preserved because durations, inSec, outSec, playbackRate never change!
      if (clipA.trackId === clipB.trackId) {
        const [first, second] = clipA.startSec <= clipB.startSec ? [clipA, clipB] : [clipB, clipA];
        const firstStart = first.startSec;
        const firstEnd = roundSec(first.startSec + first.durationSec);
        const secondStart = second.startSec;
        const delta = roundSec(second.durationSec - first.durationSec);

        // Shift any intermediate clips on the same track strictly between first and second
        if (Math.abs(delta) > 1e-6) {
          const middleClips = draft.timeline.clips.filter(
            (c) =>
              c.id !== first.id &&
              c.id !== second.id &&
              c.trackId === first.trackId &&
              c.startSec >= firstEnd - 1e-4 &&
              c.startSec < secondStart - 1e-4,
          );
          for (const mid of middleClips) {
            const prevMid = structuredClone(mid);
            mid.startSec = roundSec(Math.max(0, mid.startSec + delta));
            mid.updatedBy = actor;
            updatedClipIds.push(mid.id);
            inverseOps.push({ op: 'restore_clip', clip: prevMid });
          }
        }

        second.startSec = firstStart;
        first.startSec = roundSec(Math.max(0, secondStart + delta));
      } else {
        const tmpTrack = clipA.trackId;
        const tmpStart = clipA.startSec;
        clipA.trackId = clipB.trackId;
        clipA.startSec = clipB.startSec;
        clipB.trackId = tmpTrack;
        clipB.startSec = tmpStart;
      }

      clipA.updatedBy = actor;
      clipB.updatedBy = actor;
      updatedClipIds.push(clipA.id, clipB.id);
      changedFields.push('timeline.clips');
      inverseOps.push(
        { op: 'restore_clip', clip: prevB },
        { op: 'restore_clip', clip: prevA },
      );
      result.customSummary = `Swapped "${clipA.name}" and "${clipB.name}"`;
      break;
    }

    case 'set_transition': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      if (op.edge === 'out') {
        clip.transitionOut = op.transition;
      } else {
        clip.transitionIn = op.transition;
      }
      clip.updatedBy = actor;
      if (actor.kind === 'owner') {
        draft.ownerCutTimestamps = {
          ...(draft.ownerCutTimestamps || {}),
          [clip.id]: nowMs,
        };
      }
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_volume': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.volume = op.volume;
      if (op.muted !== undefined) clip.muted = op.muted;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_duck': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.ducking = {
        enabled: op.enabled,
        targetDb: op.targetDb,
        ...(op.amount !== undefined ? { amount: op.amount } : {}),
        ...(op.triggerTrackId ? { triggerTrackId: op.triggerTrackId } : {}),
      };
      // Generate visible volume ducking keyframes so preview == export
      const nonDuckKfs = (clip.keyframes || []).filter(
        (k) => !(k.property === 'volume' && String(k.id || '').startsWith('kf_duck_')),
      );
      if (op.enabled) {
        const speechIntervals = [];
        if (op.triggerTrackId) {
          for (const c of draft.timeline.clips) {
            if (c.trackId === op.triggerTrackId && c.id !== clip.id && !c.muted) {
              speechIntervals.push({ startSec: c.startSec, endSec: c.startSec + c.durationSec });
            }
          }
        }
        if (speechIntervals.length === 0) {
          const capTrack =
            draft.captions.tracks.find((t) => t.id === draft.captions.activeTrackId) ??
            draft.captions.tracks[0];
          for (const cue of capTrack?.cues || []) {
            speechIntervals.push({ startSec: cue.startSec, endSec: cue.endSec });
          }
        }
        if (speechIntervals.length === 0) {
          // Fall back to other non-muted audio clips (e.g. voiceover) on different tracks
          const audioTrackIds = new Set(
            draft.timeline.tracks.filter((t) => t.kind === 'audio' && !t.muted).map((t) => t.id),
          );
          for (const c of draft.timeline.clips) {
            if (c.id !== clip.id && c.trackId !== clip.trackId && audioTrackIds.has(c.trackId) && !c.muted) {
              speechIntervals.push({ startSec: c.startSec, endSec: c.startSec + c.durationSec });
            }
          }
        }
        const duckKfs = computeDuckingKeyframesForClip(clip, speechIntervals, op.targetDb ?? -12);
        clip.keyframes = [...nonDuckKfs, ...duckKfs].sort(
          (a, b) => a.property.localeCompare(b.property) || a.timeOffsetSec - b.timeOffsetSec,
        );
      } else {
        clip.keyframes = nonDuckKfs;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'link_audio': {
      const contract = await readAudioLinkContract({
        app: op.app,
        project: op.project,
        target: op.target ?? 'mix',
        libraryRootId: op.libraryRootId,
        libraries,
        workspaceDir,
      });

      const displayTitle = op.title || contract.latest.title || op.project;
      const asset = upsertAppLinkMediaAsset(draft, {
        relPath: contract.relPath,
        sha256: contract.sha256,
        sizeBytes: contract.sizeBytes,
        title: displayTitle,
        durationSec: contract.latest.durationSec,
        sampleRate: contract.latest.sampleRate,
        nowIso,
        nowMs,
      });

      const appLink = AppLinkSchema.parse({
        kind: 'app-link',
        app: contract.app,
        project: contract.project,
        target: contract.target,
        revision: contract.revision,
        follow: op.follow ?? 'latest',
        ...(contract.libraryRootId ? { libraryRootId: contract.libraryRootId } : {}),
        ...(op.title || contract.latest.title ? { title: displayTitle } : {}),
        latestRevision: contract.revision,
        newerRevisionAvailable: false,
        durationSec: contract.latest.durationSec,
        sampleRate: contract.latest.sampleRate,
        ...(contract.latest.loudnessLufs !== undefined ? { loudnessLufs: contract.latest.loudnessLufs } : {}),
      });

      const existingIdx = op.clipId
        ? draft.timeline.clips.findIndex((c) => c.id === op.clipId)
        : -1;

      if (existingIdx >= 0) {
        const clip = draft.timeline.clips[existingIdx];
        const prevClip = structuredClone(clip);
        clip.mediaId = asset.id;
        clip.name = displayTitle;
        if (op.startSec !== undefined) {
          clip.startSec = roundSec(op.startSec);
        }
        if (contract.latest.durationSec > 0) {
          clip.sourceDurationSec = roundSec(contract.latest.durationSec);
        }
        clip.appLink = appLink;
        clip.updatedBy = actor;
        updatedClipIds.push(clip.id);
        changedFields.push('timeline.clips', 'mediaBin');
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      } else {
        let trackId = op.trackId;
        if (trackId) {
          if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
            throw formatTrackNotFoundError(draft, trackId);
          }
        } else {
          const audioTrack = draft.timeline.tracks.find((t) => t.kind === 'audio');
          if (audioTrack) {
            trackId = audioTrack.id;
          } else {
            trackId = 'trk_audio_1';
            draft.timeline.tracks.push({
              id: trackId,
              kind: 'audio',
              name: 'Audio',
              order: draft.timeline.tracks.length,
              visible: true,
              muted: false,
              solo: false,
              locked: false,
              heightPx: 64,
            });
            changedFields.push('timeline.tracks');
          }
        }

        const clipId = op.clipId || `clip_${generateUlid(nowMs)}`;
        const startSec = roundSec(op.startSec ?? 0);
        const durationSec = roundSec(contract.latest.durationSec > 0 ? contract.latest.durationSec : 1);
        const clip = TimelineClipSchema.parse({
          id: clipId,
          trackId,
          mediaId: asset.id,
          name: displayTitle,
          startSec,
          durationSec,
          inSec: 0,
          outSec: durationSec,
          sourceDurationSec: durationSec,
          playbackRate: 1,
          volume: 1,
          muted: false,
          appLink,
          createdBy: actor,
          updatedBy: actor,
        });
        draft.timeline.clips.push(clip);
        if (startSec + durationSec > draft.metadata.durationSec) {
          draft.metadata.durationSec = roundSec(startSec + durationSec);
          changedFields.push('metadata.durationSec');
        }
        addedClipIds.push(clip.id);
        changedFields.push('timeline.clips', 'mediaBin');
        inverseOps.push({ op: 'remove_clip', clipId: clip.id });
      }

      const targetLabel =
        contract.target === 'mix'
          ? 'Mix'
          : contract.target.startsWith('stem:')
            ? `${contract.target.slice(5)} stem`
            : contract.target;
      result.customSummary = `Linked ${displayTitle} audio (${targetLabel}, rev ${contract.revision})`;
      break;
    }

    case 'relink_audio': {
      const relinkRes = await applyAudioRelinkToDraft(draft, {
        clipId: op.clipId,
        libraries,
        workspaceDir,
        actor,
        nowIso,
        nowMs,
        bestEffort: false,
      });
      relinkRes.changedClipIds.forEach((id) => updatedClipIds.push(id));
      relinkRes.changedFields.forEach((f) => changedFields.push(f));
      if (relinkRes.musicLockTouched) result.musicLockTouched = true;
      inverseOps.push(...relinkRes.inverseOps);
      if (relinkRes.customSummaries.length > 0) {
        result.customSummary = relinkRes.customSummaries.join('; ');
      } else if (relinkRes.flagged.length > 0) {
        const titles = relinkRes.flagged.map((f) => `'${f.title}' (rev ${f.latestRevision} available)`).join(', ');
        result.customSummary = `Checked pinned audio ${titles}`;
      } else {
        result.customSummary = 'Linked audio already up to date';
      }
      break;
    }

    case 'set_audio_follow': {
      const { clip } = findClip(draft, op.clipId);
      if (!clip.appLink) {
        throw new HttpError(400, `Clip '${op.clipId}' is not an app-linked audio clip`, 'clip_not_app_linked');
      }
      const prevClip = structuredClone(clip);
      clip.appLink = AppLinkSchema.parse({
        ...clip.appLink,
        follow: op.follow,
      });
      clip.updatedBy = actor;
      const title = clip.appLink.title || clip.name;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      result.customSummary =
        op.follow === 'pinned'
          ? `Pinned ${title} audio at rev ${clip.appLink.revision}`
          : `Set ${title} audio to follow latest`;
      break;
    }


  }
}
