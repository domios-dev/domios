import { CliError, assertKnownFlags, parseNumberFlag, parseCliEasingSpec, parseVec2Flag, parseCropFlag, parseMaskPointsFlag, apiFetch, buildActor, parseTimeSpec, uploadLocalMediaFile, applyOpsWithConflictRules } from './cli-support.mjs';

export async function runClipCommand({ env, flags, jsonMode, baseUrl, cmd, sub, rest, slug, printResult, printMutation }) {
    if (cmd === 'clips') {
      const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
      const clips = [...project.timeline.clips].sort((a, b) => a.startSec - b.startSec);
      const lines = clips.map(
        (c) =>
          `${c.id}  track=${c.trackId}  ${c.startSec.toFixed(2)}s..${(c.startSec + c.durationSec).toFixed(2)}s  "${c.name}"${c.generation ? ` [gen:${c.generation.status} ${c.generation.progress}%]` : ''}`,
      );
      printResult({ ok: true, projectSlug: slug, revision: project.metadata.revision, clips }, lines.join('\n') || 'No clips.');
      return 0;
    }

    if (cmd === 'clip') {
      if (sub === 'show') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip show <clipId>.');
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const clip = project.timeline.clips.find((c) => c.id === clipId);
        if (!clip) throw new CliError(`Clip '${clipId}' not found in project '${slug}'.`);
        printResult({ ok: true, clip }, JSON.stringify(clip, null, 2));
        return 0;
      }
      if (sub === 'add') {
        assertKnownFlags(
          flags,
          new Set(['id', 'track', 'media', 'file', 'name', 'start', 'duration', 'in', 'out', 'kind', 'ripple']),
          'clip add',
        );
        const hasAnyInput =
          typeof flags.media === 'string' ||
          typeof flags.file === 'string' ||
          typeof flags.name === 'string' ||
          typeof flags.id === 'string' ||
          Boolean(rest[0]);
        if (!hasAnyInput) {
          throw new CliError(
            'Usage: vs clip add [--track <trackId>] [--media <mediaId> | --file <localPath>] [--name <name>] [--start <sec>] [--duration <sec>] [--ripple].',
          );
        }

        let resolvedMediaId = typeof flags.media === 'string' ? flags.media : undefined;
        let autoName = typeof flags.name === 'string' ? flags.name : rest[0];
        let autoDuration;

        if (typeof flags.file === 'string') {
          const uploaded = await uploadLocalMediaFile({
            baseUrl,
            slug,
            filePath: flags.file,
            kind: typeof flags.kind === 'string' ? flags.kind : undefined,
            name: autoName,
            actor: buildActor(flags, env),
          });
          resolvedMediaId = uploaded.asset.id;
          if (!autoName) autoName = uploaded.asset.name;
          if (uploaded.asset.durationSec && flags.duration === undefined) {
            autoDuration = uploaded.asset.durationSec;
          }
        } else if (resolvedMediaId) {
          const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
          const exists = (project.mediaBin || []).some((m) => m.id === resolvedMediaId);
          if (!exists) {
            const avail = (project.mediaBin || []).map((m) => m.id).slice(0, 8).join(', ');
            throw new CliError(
              `Media '${resolvedMediaId}' not found in project '${slug}'.${avail ? ` Available media: ${avail}.` : ' Import media first with vs media import <file>.'}`,
            );
          }
        }

        const op = {
          op: 'add_clip',
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(resolvedMediaId ? { mediaId: resolvedMediaId } : {}),
          ...(autoName ? { name: autoName } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined
            ? { durationSec: parseNumberFlag(flags, 'duration') }
            : autoDuration !== undefined
              ? { durationSec: autoDuration }
              : {}),
          ...(flags.in !== undefined ? { inSec: parseNumberFlag(flags, 'in') } : {}),
          ...(flags.out !== undefined ? { outSec: parseNumberFlag(flags, 'out') } : {}),
          ...(flags.ripple ? { ripple: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const addedId = res.diff?.addedClipIds?.[0] || flags.id || '';
        printMutation(res, `Added clip '${addedId}'${resolvedMediaId ? ` (media=${resolvedMediaId})` : ''} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'move') {
        assertKnownFlags(
          flags,
          new Set(['start', 'to', 'after', 'before', 'to-bar', 'track', 'ripple', 'no-snap']),
          'clip move',
        );
        const clipId = rest[0];
        if (!clipId) {
          throw new CliError('Usage: vs clip move <clipId> [--start <sec> | --to <time> | --after <id> | --before <id> | --to-bar <N>] [--track <id>] [--ripple] [--no-snap].');
        }
        const hasAfter = typeof flags.after === 'string';
        const hasBefore = typeof flags.before === 'string';
        const hasToBar = flags['to-bar'] !== undefined && flags['to-bar'] !== true;
        const hasTo = flags.to !== undefined && flags.to !== true;
        const hasStart = flags.start !== undefined && flags.start !== true;

        if (!hasAfter && !hasBefore && !hasToBar && !hasTo && !hasStart) {
          throw new CliError('Specify one target position: --start <sec>, --to <time>, --after <id>, --before <id>, or --to-bar <N>.');
        }

        let startSec;
        let trackId = typeof flags.track === 'string' ? flags.track : undefined;
        let proj = null;
        if (hasAfter || hasBefore || hasToBar || !flags['no-snap']) {
          proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        }

        if (hasAfter) {
          const refClip = (proj?.timeline?.clips || []).find((c) => c.id === flags.after);
          if (!refClip) throw new CliError(`Reference clip '${flags.after}' not found.`);
          startSec = Number((refClip.startSec + refClip.durationSec).toFixed(6));
          if (!trackId) trackId = refClip.trackId;
        } else if (hasBefore) {
          const refClip = (proj?.timeline?.clips || []).find((c) => c.id === flags.before);
          if (!refClip) throw new CliError(`Reference clip '${flags.before}' not found.`);
          const movingClip = (proj?.timeline?.clips || []).find((c) => c.id === clipId);
          if (!movingClip) throw new CliError(`Clip '${clipId}' not found.`);
          startSec = flags.ripple
            ? refClip.startSec
            : Math.max(0, Number((refClip.startSec - movingClip.durationSec).toFixed(6)));
          if (!trackId) trackId = refClip.trackId;
        } else if (hasToBar) {
          const barNum = parseNumberFlag(flags, 'to-bar', { required: true });
          if (barNum < 1) throw new CliError('Flag --to-bar must be >= 1.');
          const bg = proj?.beatGrid;
          const beatIdx = Math.round((barNum - 1) * 4);
          if (Array.isArray(bg?.beats) && bg.beats.length > beatIdx) {
            const pt = bg.beats[beatIdx];
            const fps = bg.fps || proj?.metadata?.fps || 30;
            startSec =
              typeof pt === 'number'
                ? pt
                : pt.timeSec !== undefined
                  ? pt.timeSec
                  : pt.frame !== undefined
                    ? Number((pt.frame / fps).toFixed(6))
                    : 0;
          } else {
            const bpm = bg?.bpm || 120;
            startSec = Number((((barNum - 1) * 4 * 60) / bpm).toFixed(6));
          }
        } else if (hasTo) {
          startSec = parseTimeSpec(flags.to, 'to');
        } else {
          startSec = parseTimeSpec(flags.start, 'start');
        }

        // Optional snap to beat/cut when --no-snap is not set and --to-bar/--after/--before wasn't already exact
        if (!flags['no-snap'] && !hasAfter && !hasBefore && !hasToBar && proj?.timeline?.snapEnabled) {
          const thresh = proj.timeline.snapThresholdSec ?? 0.15;
          const candidates = [];
          const bg = proj.beatGrid;
          const fps = bg?.fps || proj.metadata?.fps || 30;
          if (Array.isArray(bg?.beats)) {
            for (const pt of bg.beats) {
              const sec =
                typeof pt === 'number'
                  ? pt
                  : pt?.timeSec !== undefined
                    ? pt.timeSec
                    : pt?.frame !== undefined
                      ? pt.frame / fps
                      : null;
              if (sec !== null) candidates.push(sec);
            }
          }
          for (const c of proj.timeline.clips || []) {
            if (c.id === clipId) continue;
            candidates.push(c.startSec, c.startSec + c.durationSec);
          }
          let best = startSec;
          let bestDist = thresh + 1e-9;
          for (const cand of candidates) {
            const d = Math.abs(cand - startSec);
            if (d <= thresh && d < bestDist) {
              bestDist = d;
              best = Number(cand.toFixed(6));
            }
          }
          startSec = best;
        }

        const op = {
          op: 'move_clip',
          clipId,
          startSec,
          ...(trackId ? { trackId } : {}),
          ...(flags.ripple ? { ripple: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        let tfRowsSuffix = '';
        if (!jsonMode && res.ok !== false && !res.dryRun) {
          const movedClip = res.project?.timeline?.clips?.find((c) => c.id === clipId);
          const affectedTrackIds = [...new Set([trackId, movedClip?.trackId].filter(Boolean))];
          if (affectedTrackIds.length > 0) {
            const rows = await apiFetch(
              baseUrl,
              `/api/projects/${encodeURIComponent(slug)}/timeline-text?tracks=${encodeURIComponent(affectedTrackIds.join(','))}`,
            ).catch(() => '');
            if (typeof rows === 'string' && rows.trim()) {
              tfRowsSuffix = `\n${rows.trim()}`;
            }
          }
        }
        printMutation(
          res,
          `Moved clip '${clipId}' to ${op.startSec}s${flags.ripple ? ' (ripple)' : ''} (rev ${res.revision}).${tfRowsSuffix}`,
        );
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'swap') {
        const clipIdA = rest[0];
        const clipIdB = rest[1];
        if (!clipIdA || !clipIdB) {
          throw new CliError('Usage: vs clip swap <clipIdA> <clipIdB>.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'swap_clips', clipIdA, clipIdB }],
          flags,
          env,
        });
        let tfRowsSuffix = '';
        if (!jsonMode && res.ok !== false && !res.dryRun) {
          const clipA = res.project?.timeline?.clips?.find((c) => c.id === clipIdA);
          const clipB = res.project?.timeline?.clips?.find((c) => c.id === clipIdB);
          const affectedTrackIds = [...new Set([clipA?.trackId, clipB?.trackId].filter(Boolean))];
          if (affectedTrackIds.length > 0) {
            const rows = await apiFetch(
              baseUrl,
              `/api/projects/${encodeURIComponent(slug)}/timeline-text?tracks=${encodeURIComponent(affectedTrackIds.join(','))}`,
            ).catch(() => '');
            if (typeof rows === 'string' && rows.trim()) {
              tfRowsSuffix = `\n${rows.trim()}`;
            }
          }
        }
        printMutation(
          res,
          `Swapped clips '${clipIdA}' and '${clipIdB}' (rev ${res.revision}).${tfRowsSuffix}`,
        );
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'trim') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip trim <clipId> [--start S] [--end E] [--duration D].');
        const op = {
          op: 'trim_clip',
          clipId,
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
          ...(flags.in !== undefined ? { inSec: parseNumberFlag(flags, 'in') } : {}),
          ...(flags.out !== undefined ? { outSec: parseNumberFlag(flags, 'out') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Trimmed clip '${clipId}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'split') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip split <clipId> --at <sec>.');
        const op = {
          op: 'split_clip',
          clipId,
          atSec: parseNumberFlag(flags, 'at', { required: true }),
          ...(typeof flags['right-id'] === 'string' ? { rightClipId: flags['right-id'] } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Split clip '${clipId}' at ${op.atSec}s -> '${res.diff.addedClipIds[0]}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'rm' || sub === 'remove') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip rm <clipId> [--ripple].');
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'remove_clip', clipId, ...(flags.ripple ? { ripple: true } : {}) }],
          flags,
          env,
        });
        printMutation(res, `Removed clip '${clipId}'${flags.ripple ? ' (ripple)' : ''} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'pip') {
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : null);
        const corner = typeof flags.corner === 'string' ? flags.corner : null;
        if (!clipId || !corner || !['tl', 'tr', 'bl', 'br'].includes(corner)) {
          throw new CliError('Usage: vs clip pip <clipId> --corner tl|tr|bl|br [--size 25|33] [--inset 8] [--radius 12].');
        }
        const size = parseNumberFlag(flags, 'size', { defaultValue: 25 });
        if (size !== 25 && size !== 33) {
          throw new CliError('Flag --size for clip pip must be 25 or 33.');
        }
        const insetPx = parseNumberFlag(flags, 'inset', { defaultValue: 8 });
        const radiusPx = flags.radius !== undefined ? parseNumberFlag(flags, 'radius') : undefined;
        const op = {
          op: 'set_pip',
          clipId,
          corner,
          size,
          insetPx,
          ...(radiusPx !== undefined ? { radiusPx } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Set PiP on '${clipId}' (${corner}, ${size}%, inset=${insetPx}px, rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'transform') {
        assertKnownFlags(
          flags,
          new Set(['x', 'y', 'scale', 'rot', 'rotation', 'anchor', 'crop', 'opacity', 'blend', 'at', 'ease', 'replace']),
          'clip transform',
        );
        const clipId = rest[0];
        if (!clipId) {
          throw new CliError(
            'Usage: vs clip transform <clipId> [--x N] [--y N] [--scale N|Sx,Sy] [--rot DEG] [--anchor Ax,Ay] [--crop T,R,B,L] [--opacity 0..1] [--blend MODE] [--at TIME] [--ease EASE] [--dry-run].',
          );
        }
        const hasAt = flags.at !== undefined && flags.at !== true;
        const rotFlag = flags.rot !== undefined ? 'rot' : flags.rotation !== undefined ? 'rotation' : null;

        if (hasAt) {
          const { easing, bezier } = parseCliEasingSpec(flags.ease);
          const time = String(flags.at).trim();
          const ops = [];
          if (flags.x !== undefined) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.pos.x', time, value: parseNumberFlag(flags, 'x'), easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.y !== undefined) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.pos.y', time, value: parseNumberFlag(flags, 'y'), easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.scale !== undefined) {
            const sc = parseVec2Flag(flags.scale, 'scale', { allowScalar: true });
            if (sc.uniform) {
              ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.scale', time, value: sc.x, easing, ...(bezier ? { bezier } : {}) });
            } else {
              ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.scale.x', time, value: sc.x, easing, ...(bezier ? { bezier } : {}) });
              ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.scale.y', time, value: sc.y, easing, ...(bezier ? { bezier } : {}) });
            }
          }
          if (rotFlag) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.rot', time, value: parseNumberFlag(flags, rotFlag), easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.anchor !== undefined) {
            const anc = parseVec2Flag(flags.anchor, 'anchor');
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.anchor.x', time, value: anc.x, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.anchor.y', time, value: anc.y, easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.crop !== undefined) {
            const c = parseCropFlag(flags.crop);
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.top', time, value: c.top, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.right', time, value: c.right, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.bottom', time, value: c.bottom, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.left', time, value: c.left, easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.opacity !== undefined) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.opacity', time, value: parseNumberFlag(flags, 'opacity'), easing, ...(bezier ? { bezier } : {}) });
          }
          if (typeof flags.blend === 'string') {
            ops.push({ op: 'set_clip_transform', clipId, transform: { blendMode: flags.blend } });
          }
          if (ops.length === 0) {
            throw new CliError('Specify at least one transform property (--x, --y, --scale, --rot, --anchor, --crop, --opacity, --blend) with --at.');
          }
          const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
          printMutation(res, `Set ${ops.length} transform keyframe(s) on '${clipId}' at ${time} (rev ${res.revision}).`);
          return res.ok === false ? 1 : 0;
        }

        const transformPatch = {};
        if (flags.x !== undefined || flags.y !== undefined) {
          let curPos = { x: 0.5, y: 0.5 };
          if (flags.x === undefined || flags.y === undefined) {
            const proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
            const cl = (proj.timeline?.clips || []).find((c) => c.id === clipId);
            if (cl?.transform?.position) {
              curPos = { x: cl.transform.position.x, y: cl.transform.position.y };
            }
          }
          transformPatch.position = {
            x: flags.x !== undefined ? parseNumberFlag(flags, 'x') : curPos.x,
            y: flags.y !== undefined ? parseNumberFlag(flags, 'y') : curPos.y,
          };
        }
        if (flags.scale !== undefined) {
          const sc = parseVec2Flag(flags.scale, 'scale', { allowScalar: true });
          transformPatch.scale = { x: sc.x, y: sc.y };
        }
        if (rotFlag) {
          transformPatch.rotation = parseNumberFlag(flags, rotFlag);
        }
        if (flags.anchor !== undefined) {
          const anc = parseVec2Flag(flags.anchor, 'anchor');
          transformPatch.anchor = { x: anc.x, y: anc.y };
        }
        if (flags.crop !== undefined) {
          transformPatch.crop = parseCropFlag(flags.crop);
        }
        if (flags.opacity !== undefined) {
          transformPatch.opacity = parseNumberFlag(flags, 'opacity');
        }
        if (typeof flags.blend === 'string') {
          transformPatch.blendMode = flags.blend;
        }
        if (Object.keys(transformPatch).length === 0 && !flags.replace) {
          throw new CliError('Specify at least one transform flag (--x, --y, --scale, --rot, --anchor, --crop, --opacity, --blend).');
        }
        const op = {
          op: 'set_clip_transform',
          clipId,
          transform: transformPatch,
          ...(flags.replace ? { replace: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated transform on '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      throw new CliError(`Unknown clip subcommand '${sub}'; valid subcommands: show, add, move, swap, trim, split, rm, pip, transform.`);
    }

    // ------------------------------------------------------------------------
    // mask add | rm | ls
    // ------------------------------------------------------------------------
    if (cmd === 'mask') {
      if (sub === 'add') {
        assertKnownFlags(
          flags,
          new Set([
            'shape',
            'id',
            'angle',
            'progress',
            'feather',
            'invert',
            'expansion',
            'mode',
            'x',
            'y',
            'w',
            'h',
            'width',
            'height',
            'rot',
            'rotation',
            'cx',
            'cy',
            'center-x',
            'center-y',
            'start-angle',
            'points',
          ]),
          'mask add',
        );
        const clipId = rest[0];
        const shape = typeof flags.shape === 'string' ? flags.shape.trim() : '';
        if (!clipId || !shape) {
          throw new CliError(
            'Usage: vs mask add <clipId> --shape rect|ellipse|polygon|bezier|linear_wipe|radial_wipe [options] [--dry-run].',
          );
        }
        const mask = {
          shape,
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          ...(flags.feather !== undefined ? { feather: parseNumberFlag(flags, 'feather') } : {}),
          ...(flags.invert ? { invert: true } : {}),
          ...(flags.expansion !== undefined ? { expansion: parseNumberFlag(flags, 'expansion') } : {}),
          ...(typeof flags.mode === 'string' ? { mode: flags.mode } : {}),
          ...(flags.x !== undefined ? { x: parseNumberFlag(flags, 'x') } : {}),
          ...(flags.y !== undefined ? { y: parseNumberFlag(flags, 'y') } : {}),
          ...(flags.w !== undefined
            ? { width: parseNumberFlag(flags, 'w') }
            : flags.width !== undefined
              ? { width: parseNumberFlag(flags, 'width') }
              : {}),
          ...(flags.h !== undefined
            ? { height: parseNumberFlag(flags, 'h') }
            : flags.height !== undefined
              ? { height: parseNumberFlag(flags, 'height') }
              : {}),
          ...(flags.rot !== undefined
            ? { rotation: parseNumberFlag(flags, 'rot') }
            : flags.rotation !== undefined
              ? { rotation: parseNumberFlag(flags, 'rotation') }
              : {}),
          ...(flags.angle !== undefined ? { angle: parseNumberFlag(flags, 'angle') } : {}),
          ...(flags.progress !== undefined ? { progress: parseNumberFlag(flags, 'progress') } : {}),
          ...(flags.cx !== undefined
            ? { centerX: parseNumberFlag(flags, 'cx') }
            : flags['center-x'] !== undefined
              ? { centerX: parseNumberFlag(flags, 'center-x') }
              : {}),
          ...(flags.cy !== undefined
            ? { centerY: parseNumberFlag(flags, 'cy') }
            : flags['center-y'] !== undefined
              ? { centerY: parseNumberFlag(flags, 'center-y') }
              : {}),
          ...(flags['start-angle'] !== undefined ? { startAngle: parseNumberFlag(flags, 'start-angle') } : {}),
          ...(typeof flags.points === 'string' ? { points: parseMaskPointsFlag(flags.points) } : {}),
        };
        const op = { op: 'add_clip_mask', clipId, mask };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Added ${shape} mask to '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      if (sub === 'rm' || sub === 'remove') {
        assertKnownFlags(flags, new Set([]), 'mask rm');
        const clipId = rest[0];
        const target = rest[1];
        if (!clipId || target === undefined) {
          throw new CliError('Usage: vs mask rm <clipId> <indexOrId> [--dry-run].');
        }
        const op = /^\d+$/.test(target)
          ? { op: 'remove_clip_mask', clipId, index: Number(target) }
          : { op: 'remove_clip_mask', clipId, maskId: target };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Removed mask '${target}' from '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      if (sub === 'ls' || sub === 'list') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs mask ls <clipId>.');
        const proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const clip = (proj.timeline?.clips || []).find((c) => c.id === clipId);
        if (!clip) throw new CliError(`Clip '${clipId}' not found in project '${slug}'.`);
        const masks = clip.masks || [];
        const lines = masks.map(
          (m, idx) => `#${idx}  ${m.id}  [${m.shape}]  mode=${m.mode}  feather=${m.feather}px${m.invert ? '  invert' : ''}`,
        );
        printResult({ ok: true, clipId, masks }, lines.join('\n') || 'No masks.');
        return 0;
      }

      throw new CliError(`Unknown mask subcommand '${sub}'; valid subcommands: add, rm, ls.`);
    }

    // ------------------------------------------------------------------------
    // key set | rm
    // ------------------------------------------------------------------------
    if (cmd === 'key') {
      if (sub === 'set') {
        assertKnownFlags(flags, new Set(['ease']), 'key set');
        const clipId = rest[0];
        const property = rest[1];
        const pairs = rest.slice(2);
        if (!clipId || !property || pairs.length === 0) {
          throw new CliError(
            'Usage: vs key set <clipId> <prop> <t>=<value> [<t2>=<value2> ...] [--ease linear|ease|in|out|inout|bezier(x1,y1,x2,y2)] [--dry-run].',
          );
        }
        const { easing, bezier } = parseCliEasingSpec(flags.ease);
        const ops = pairs.map((token) => {
          const eqIdx = token.indexOf('=');
          if (eqIdx <= 0 || eqIdx === token.length - 1) {
            throw new CliError(`Invalid keyframe pair '${token}'; expected '<time>=<value>' (e.g. 0s=0 or @beat3=1).`);
          }
          const time = token.slice(0, eqIdx).trim();
          const valStr = token.slice(eqIdx + 1).trim();
          const value = Number(valStr);
          if (!Number.isFinite(value)) {
            throw new CliError(`Keyframe value '${valStr}' in '${token}' must be a finite number.`);
          }
          return {
            op: 'set_clip_keyframe',
            clipId,
            property,
            time,
            value,
            easing,
            ...(bezier ? { bezier } : {}),
          };
        });
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
        printMutation(
          res,
          `Set ${ops.length} keyframe(s) on '${clipId}' (${property}, ease=${easing}) (rev ${res.revision}).`,
        );
        return res.ok === false ? 1 : 0;
      }

      if (sub === 'rm' || sub === 'remove') {
        assertKnownFlags(flags, new Set(['at']), 'key rm');
        const clipId = rest[0];
        const target = rest[1];
        if (!clipId || !target) {
          throw new CliError('Usage: vs key rm <clipId> <keyframeIdOrProp> [--at TIME] [--dry-run].');
        }
        const op = { op: 'remove_clip_keyframe', clipId };
        if (target.startsWith('xf.') || target.startsWith('mask.')) {
          op.property = target;
          if (flags.at !== undefined && flags.at !== true) {
            op.timeSec = parseNumberFlag(flags, 'at');
          }
        } else {
          op.keyframeId = target;
        }
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Removed keyframe '${target}' from '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      throw new CliError(`Unknown key subcommand '${sub}'; valid subcommands: set, rm.`);
    }

    // ------------------------------------------------------------------------
    // preset apply <reveal-diagonal|pip|split-2up|split-3up> <clipId...>
    // ------------------------------------------------------------------------
    if (cmd === 'preset') {
      if (sub === 'apply') {
        assertKnownFlags(
          flags,
          new Set(['angle', 'feather', 'beats', 'start', 'end', 'direction', 'corner', 'scale', 'inset', 'ease']),
          'preset apply',
        );
        const preset = rest[0];
        const clipIds = rest.slice(1);
        if (!preset || clipIds.length === 0) {
          throw new CliError(
            'Usage: vs preset apply <reveal-diagonal|pip|split-2up|split-3up> <clipId...> [--angle DEG] [--feather PX] [--beats N] [--start SEC] [--end SEC] [--direction tb|lr] [--corner br|bl|tr|tl] [--dry-run].',
          );
        }
        const options = {};
        if (flags.angle !== undefined) options.angle = parseNumberFlag(flags, 'angle');
        if (flags.feather !== undefined) options.feather = parseNumberFlag(flags, 'feather');
        if (flags.beats !== undefined) options.beats = parseNumberFlag(flags, 'beats');
        if (flags.start !== undefined) options.startSec = parseNumberFlag(flags, 'start');
        if (flags.end !== undefined) options.endSec = parseNumberFlag(flags, 'end');
        if (typeof flags.direction === 'string') options.direction = flags.direction;
        if (typeof flags.corner === 'string') options.corner = flags.corner;
        if (flags.scale !== undefined) options.scale = parseNumberFlag(flags, 'scale');
        if (flags.inset !== undefined) options.inset = parseNumberFlag(flags, 'inset');
        if (typeof flags.ease === 'string') options.easing = parseCliEasingSpec(flags.ease).easing;

        const op = {
          op: 'apply_compositing_preset',
          preset,
          clipIds,
          ...(Object.keys(options).length > 0 ? { options } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Applied preset '${preset}' to ${clipIds.join(', ')} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      throw new CliError(`Unknown preset subcommand '${sub}'; valid subcommands: apply.`);
    }

    // ------------------------------------------------------------------------
    // ops apply <file.json|-> [--dry-run]
    // ------------------------------------------------------------------------
}
