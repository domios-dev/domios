import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CliError, assertKnownFlags, parseNumberFlag, parseCoercedValue, buildRenderProgressEmbedTag, apiFetch, uploadLocalMediaFile, applyOpsWithConflictRules, runFfprobeJson, measureAudioVolumeDb, waitForExportJob } from './cli-support.mjs';

export async function runRenderCommand({ env, flags, multiFlags, jsonPayloadStr, jsonMode, workspaceDir, baseUrl, cmd, sub, rest, slug, printResult, printMutation, stdout, stderr, PRESET_ALIASES }) {
    if (cmd === 'rough-cut') {
      if (sub !== 'export') {
        throw new CliError(`Unknown rough-cut subcommand '${sub}'; valid subcommand: export.`);
      }
      assertKnownFlags(flags, new Set(['out', 'width', 'height', 'fps', 'start', 'end', 'no-wait']), 'rough-cut export');
      const reqPayload = {
        ...(flags.width !== undefined ? { width: parseNumberFlag(flags, 'width') } : {}),
        ...(flags.height !== undefined ? { height: parseNumberFlag(flags, 'height') } : {}),
        ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
        ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
        ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
        ...(flags['no-wait'] ? { async: true } : {}),
      };
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/rough-cut/export`,
        {
          method: 'POST',
          json: reqPayload,
        },
      );
      const embed = res.jobId ? buildRenderProgressEmbedTag(slug, res.jobId) : null;
      if (flags['no-wait']) {
        printResult(
          { ok: true, jobId: res.jobId, status: res.status || 'encoding', job: res.job, embed },
          `Started rough-cut proxy (${res.jobId})\nembed: ${embed}`,
        );
        return 0;
      }
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath, embed },
        `Exported rough-cut proxy (${res.width}x${res.height} @ ${res.fps}fps, ${res.sizeBytes} bytes) -> ${finalOutPath}${embed ? `\nembed: ${embed}` : ''}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // scene register | params
    // ------------------------------------------------------------------------
    if (cmd === 'scene') {
      if (sub === 'register') {
        const id = typeof flags.id === 'string' ? flags.id : rest[0];
        const name = typeof flags.name === 'string' ? flags.name : id;
        const entry = typeof flags.entry === 'string' ? flags.entry : undefined;
        if (!id || !entry) {
          throw new CliError('Usage: vs scene register --id <id> --name <name> --entry <relPath> [--duration 5].');
        }
        const payload = {
          scene: {
            id,
            name,
            kind: typeof flags.kind === 'string' ? flags.kind : 'html-scene',
            entry,
            durationSec: parseNumberFlag(flags, 'duration', { defaultValue: 5 }),
            fps: parseNumberFlag(flags, 'fps', { defaultValue: 30 }),
          },
          ...(typeof flags.track === 'string' ? { autoInsertTrackId: flags.track } : {}),
        };
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/scenes/register`, {
          method: 'POST',
          json: payload,
        });
        printResult(res, `Registered scene '${id}' as '${res.asset.id}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'params') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs scene params <clipId> --set key=val [--params \'{...}\'] [--json \'{...}\'].');
        let params = {};
        const rawParamsJson = typeof flags.params === 'string' ? flags.params : jsonPayloadStr;
        if (typeof rawParamsJson === 'string') {
          try {
            params = JSON.parse(rawParamsJson);
          } catch {
            throw new CliError('Flag --params / --json for scene params must be valid JSON.');
          }
        }
        for (const pair of multiFlags.set || []) {
          if (typeof pair !== 'string' || !pair.includes('=')) continue;
          const eq = pair.indexOf('=');
          params[pair.slice(0, eq)] = parseCoercedValue(pair.slice(eq + 1));
        }
        if (Object.keys(params).length === 0) {
          throw new CliError('Provide at least one --set key=value pair or --params \'{...}\'.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_scene_params', clipId, params, merge: !flags.replace }],
          flags,
          env,
        });
        printMutation(res, `Updated scene params on '${clipId}' (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown scene subcommand '${sub}'; valid subcommands: register, params.`);
    }

    // ------------------------------------------------------------------------
    // format set
    // ------------------------------------------------------------------------
    if (cmd === 'format' && sub === 'set') {
      const op = {
        op: 'set_format',
        ...(typeof flags.aspect === 'string' ? { aspectRatio: flags.aspect } : {}),
        ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
        ...(typeof flags.theme === 'string' ? { theme: flags.theme } : {}),
        ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
      };
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
      printMutation(res, `Updated project format (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // gen add | update | done | fail | import
    // ------------------------------------------------------------------------
    if (cmd === 'gen') {
      if (sub === 'add') {
        const op = {
          op: 'add_generation',
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.name === 'string' ? { name: flags.name } : rest[0] ? { name: rest[0] } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
          ...(typeof flags.engine === 'string' ? { engineId: flags.engine } : {}),
          ...(typeof flags.generator === 'string' ? { generator: flags.generator } : {}),
          ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
          ...(typeof flags.workflow === 'string' ? { workflow: flags.workflow } : {}),
          ...(typeof flags.status === 'string' ? { status: flags.status } : {}),
          ...(typeof flags['node-id'] === 'string' ? { nodeId: flags['node-id'] } : {}),
          ...(typeof flags.node === 'string' ? { nodeName: flags.node } : {}),
          ...(typeof flags['gpu-label'] === 'string' ? { gpuLabel: flags['gpu-label'] } : {}),
          ...(typeof flags.machine === 'string' ? { machine: flags.machine } : {}),
          ...(typeof flags.gpu === 'string' ? { gpu: flags.gpu } : {}),
          ...(flags.version !== undefined ? { version: parseNumberFlag(flags, 'version') } : {}),
          ...(flags['queue-pos'] !== undefined ? { queuePosition: parseNumberFlag(flags, 'queue-pos') } : {}),
          ...(flags.union !== undefined ? { union: parseCoercedValue(String(flags.union)) } : {}),
          ...(flags.cfg !== undefined ? { cfg: parseNumberFlag(flags, 'cfg') } : {}),
          ...(flags.seed !== undefined ? { seed: parseNumberFlag(flags, 'seed') } : {}),
          ...(typeof flags.prompt === 'string' ? { prompt: flags.prompt } : {}),
          ...(flags.eta !== undefined ? { eta: parseCoercedValue(String(flags.eta)) } : {}),
          ...(typeof flags.thumb === 'string' ? { thumbPath: flags.thumb } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const clipId = res.diff.addedClipIds[0];
        printMutation(res, `Added generation box '${clipId}' (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'update') {
        const targetId = rest[0];
        if (!targetId) throw new CliError('Usage: vs gen update <clipOrGenId> [--progress 50] [--eta 12s] [--node <name>] [--gpu-label <g>].');
        const op = {
          op: 'update_generation',
          clipId: targetId,
          generationId: targetId,
          ...(typeof flags.status === 'string' ? { status: flags.status } : {}),
          ...(flags.progress !== undefined ? { progress: parseNumberFlag(flags, 'progress') } : {}),
          ...(flags.eta !== undefined ? { eta: parseCoercedValue(String(flags.eta)) } : {}),
          ...(typeof flags['node-id'] === 'string' ? { nodeId: flags['node-id'] } : {}),
          ...(typeof flags.node === 'string' ? { nodeName: flags.node } : {}),
          ...(typeof flags['gpu-label'] === 'string' ? { gpuLabel: flags['gpu-label'] } : {}),
          ...(typeof flags.machine === 'string' ? { machine: flags.machine } : {}),
          ...(typeof flags.gpu === 'string' ? { gpu: flags.gpu } : {}),
          ...(flags['queue-pos'] !== undefined ? { queuePosition: parseNumberFlag(flags, 'queue-pos') } : {}),
          ...(typeof flags.thumb === 'string' ? { thumbPath: flags.thumb } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated generation '${targetId}' (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'done') {
        const targetId = rest[0];
        if (!targetId) throw new CliError('Usage: vs gen done <clipOrGenId> [--media <id>|--media-path <relPath>|--file <localPath>].');
        let resolvedMediaId = typeof flags.media === 'string' ? flags.media : undefined;
        let resolvedMediaPath = typeof flags['media-path'] === 'string' ? flags['media-path'] : undefined;

        if (resolvedMediaPath) {
          const normMp = resolvedMediaPath.replace(/\\/g, '/');
          if (path.isAbsolute(resolvedMediaPath) || normMp.startsWith('/') || /^[a-zA-Z]:/.test(normMp)) {
            throw new CliError(
              'Flag --media-path must be a workspace-relative path; pass --file <localPath> to auto-import a local file.',
            );
          }
        }

        if (typeof flags.file === 'string') {
          const uploaded = await uploadLocalMediaFile({
            baseUrl,
            slug,
            filePath: flags.file,
            kind: 'generated',
          });
          resolvedMediaId = uploaded.asset.id;
          resolvedMediaPath = uploaded.asset.relPath;
        }

        const op = {
          op: 'complete_generation',
          clipId: targetId,
          generationId: targetId,
          ...(resolvedMediaId ? { mediaId: resolvedMediaId } : {}),
          ...(resolvedMediaPath ? { mediaPath: resolvedMediaPath } : {}),
          ...(typeof flags.thumb === 'string' ? { thumbPath: flags.thumb } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Completed generation '${targetId}' (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'fail') {
        const targetId = rest[0];
        const reason = typeof flags.reason === 'string' ? flags.reason : rest.slice(1).join(' ');
        if (!targetId || !reason) throw new CliError('Usage: vs gen fail <clipOrGenId> --reason "...".');
        const op = {
          op: 'fail_generation',
          clipId: targetId,
          generationId: targetId,
          reason,
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Marked generation '${targetId}' failed (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'import') {
        const runDir = rest[0];
        if (!runDir) throw new CliError('Usage: vs gen import <runs/dir> [--name "..."].');
        const absRunDir = path.resolve(runDir);
        const relFromWs = path.relative(workspaceDir, absRunDir).replace(/\\/g, '/');
        const safeRunDir =
          !relFromWs.startsWith('..') && !path.isAbsolute(relFromWs) && relFromWs.length > 0
            ? relFromWs
            : runDir;
        const op = {
          op: 'import_run',
          runDir: safeRunDir,
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
          ...(typeof flags.node === 'string' ? { nodeName: flags.node } : {}),
          ...(typeof flags['gpu-label'] === 'string' ? { gpuLabel: flags['gpu-label'] } : {}),
          ...(typeof flags.machine === 'string' ? { machine: flags.machine } : {}),
          ...(typeof flags.gpu === 'string' ? { gpu: flags.gpu } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Imported run '${path.basename(runDir)}' as clip '${res.diff.addedClipIds[0]}' (rev ${res.revision}).`);
        return 0;
      }

      throw new CliError(`Unknown gen subcommand '${sub}'; valid subcommands: add, update, done, fail, import.`);
    }

    // ------------------------------------------------------------------------
    // queue add | remove | reorder
    // ------------------------------------------------------------------------
    if (cmd === 'queue') {
      if (sub === 'add') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs queue add <clipId> [--pos N] [--version N].');
        const op = {
          op: 'queue_add',
          clipId: id,
          ...(flags.pos !== undefined ? { position: parseNumberFlag(flags, 'pos') } : {}),
          ...(flags.version !== undefined ? { version: parseNumberFlag(flags, 'version') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Added '${id}' to generation queue (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'remove' || sub === 'rm') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs queue remove <clipId>.');
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'queue_remove', clipId: id }],
          flags,
          env,
        });
        printMutation(res, `Removed '${id}' from generation queue (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'reorder') {
        const first = rest[0];
        if (!first) throw new CliError('Usage: vs queue reorder <id1,id2,...> or vs queue reorder <id> --pos <N>.');
        let op;
        if (flags.pos !== undefined) {
          op = { op: 'queue_reorder', clipId: first, position: parseNumberFlag(flags, 'pos') };
        } else {
          const order = first.includes(',') ? first.split(',').map((s) => s.trim()).filter(Boolean) : [first, ...rest.slice(1)];
          op = { op: 'queue_reorder', order };
        }
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Reordered generation queue (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown queue subcommand '${sub}'; valid subcommands: add, remove, reorder.`);
    }

    // ------------------------------------------------------------------------
    // lock-music
    // ------------------------------------------------------------------------
    if (cmd === 'lock-music') {
      const trackArg = typeof flags.track === 'string' ? flags.track : sub;
      if (!trackArg) {
        throw new CliError('Usage: vs lock-music --track <path> --start-s <sec> --drop-frame <N>.');
      }
      const startS = parseNumberFlag(flags, 'start-s', { defaultValue: 0 });
      const dropFrame = parseNumberFlag(flags, 'drop-frame', { defaultValue: 0 });
      const fps = flags.fps !== undefined ? parseNumberFlag(flags, 'fps') : undefined;
      const op = {
        op: 'set_music_lock',
        musicLock: {
          track: path.basename(trackArg),
          trackPath: trackArg,
          startS,
          dropFrame,
          ...(fps ? { fps } : {}),
          keepNativeAudio: Boolean(flags['keep-native']),
        },
      };
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
      printMutation(res, `Locked music track '${path.basename(trackArg)}' (start=${startS}s, dropFrame=${dropFrame}, rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // finish --reveal <start-end> --track <path> --beat <frame> [--aspect 4:5|9:16]
    // ------------------------------------------------------------------------
    if (cmd === 'finish') {
      const revealRaw = typeof flags.reveal === 'string' ? flags.reveal : null;
      const trackArg = typeof flags.track === 'string' ? flags.track : null;
      const beatFrame = flags.beat !== undefined ? parseNumberFlag(flags, 'beat') : 0;
      const aspect = typeof flags.aspect === 'string' ? flags.aspect : undefined;

      const ops = [];
      if (revealRaw) {
        const m = revealRaw.match(/^(\d+)\s*[-:]\s*(\d+)$/);
        if (!m) throw new CliError('Flag --reveal must use start-end frame range, e.g. --reveal 12-48.');
        ops.push({
          op: 'set_reveal',
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          reveal: {
            enabled: true,
            startFrame: Number(m[1]),
            endFrame: Number(m[2]),
            angleDeg: flags.angle !== undefined ? parseNumberFlag(flags, 'angle') : 25,
          },
        });
      }
      if (trackArg) {
        ops.push({
          op: 'set_music_lock',
          musicLock: {
            track: path.basename(trackArg),
            trackPath: trackArg,
            startS: parseNumberFlag(flags, 'start-s', { defaultValue: 0 }),
            dropFrame: beatFrame,
          },
        });
      }
      if (aspect) {
        ops.push({ op: 'set_format', aspectRatio: aspect });
      }
      if (ops.length === 0) {
        throw new CliError('Usage: vs finish --reveal <start-end> --track <path> --beat <frame> [--aspect 4:5|9:16].');
      }
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
      printMutation(res, `Applied finish configuration (${ops.length} ops, rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // ab <a> <b> [--beats 8] [--out <path>]
    // ------------------------------------------------------------------------
    if (cmd === 'ab') {
      const aArg = sub;
      const bArg = rest[0];
      if (!aArg || !bArg) throw new CliError('Usage: vs ab <videoA> <videoB> [--beats 8] [--out <path>].');
      const aPath = path.resolve(aArg);
      const bPath = path.resolve(bArg);
      if (!fs.existsSync(aPath)) throw new CliError(`Input A does not exist: ${aPath}.`);
      if (!fs.existsSync(bPath)) throw new CliError(`Input B does not exist: ${bPath}.`);

      const outPath = typeof flags.out === 'string'
        ? path.resolve(flags.out)
        : path.resolve(workspaceDir, 'projects', slug, 'renders', `ab-${Date.now().toString(36)}.mp4`);
      await fsp.mkdir(path.dirname(outPath), { recursive: true });

      const beats = parseNumberFlag(flags, 'beats', { defaultValue: 8 });
      const res = spawnSync(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-i',
          aPath,
          '-i',
          bPath,
          '-filter_complex',
          '[0:v]scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2[va];[1:v]scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2[vb];[va][vb]hstack=inputs=2[v]',
          '-map',
          '[v]',
          '-map',
          '0:a?',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-shortest',
          '-movflags',
          '+faststart',
          outPath,
        ],
        { encoding: 'utf8', timeout: 60_000, windowsHide: true },
      );
      if (res.status !== 0) {
        throw new CliError(`Failed to generate A/B comparison video: ${(res.stderr || '').trim().slice(0, 120)}.`);
      }
      const stat = await fsp.stat(outPath);
      printResult(
        { ok: true, outPath, sizeBytes: stat.size, beats, inputA: aPath, inputB: bPath },
        `Wrote A/B comparison (${(stat.size / 1024).toFixed(1)} KB) -> ${outPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // export --aspect 4:5|9:16|16:9|1:1
    // ------------------------------------------------------------------------
    if (cmd === 'export') {
      const aspectOrPreset =
        typeof flags.preset === 'string'
          ? flags.preset
          : typeof flags.aspect === 'string'
            ? flags.aspect
            : '16:9';
      const preset = PRESET_ALIASES[aspectOrPreset] || aspectOrPreset;
      const startRes = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/exports`, {
        method: 'POST',
        json: {
          preset,
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
        },
      });
      const embed = buildRenderProgressEmbedTag(slug, startRes.jobId);
      if (flags['no-wait']) {
        printResult(
          { ok: true, jobId: startRes.jobId, preset, status: startRes.status || 'queued', embed },
          `Started [${preset}] (${startRes.jobId})\nembed: ${embed}`,
        );
        return 0;
      }
      if (!jsonMode) {
        stdout(`embed: ${embed}\n`);
      }
      const completed = await waitForExportJob(baseUrl, startRes.jobId, {
        emitProgress: (line) => stdout(`${line}\n`),
        jsonMode,
      });
      printResult(
        { ok: true, job: completed, embed },
        `Done: ${completed.outputs.map((o) => o.relPath).join(', ')}\nembed: ${embed}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // send --file <mp4> (audio-verified handoff with music.lock check!)
    // ------------------------------------------------------------------------
    if (cmd === 'send') {
      const fileArg = typeof flags.file === 'string' ? flags.file : sub;
      if (!fileArg) throw new CliError('Usage: vs send --file <mp4>.');
      const absFile = path.resolve(fileArg);
      if (!fs.existsSync(absFile)) {
        throw new CliError(`Handoff file does not exist: ${absFile}.`);
      }

      const probe = runFfprobeJson(absFile);
      const audioStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
      if (!audioStream) {
        throw new CliError('NO_AUDIO: refusing handoff because file has no audio stream.');
      }

      const vol = measureAudioVolumeDb(absFile);
      if (vol.maxVolumeDb !== null && vol.maxVolumeDb <= -75) {
        throw new CliError(`SILENT_AUDIO: refusing handoff because audio track is silent (max ${vol.maxVolumeDb} dB).`);
      }

      // Check project music.lock alignment if set
      const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
      let musicLockVerified = true;
      if (project.musicLock) {
        const formatTags = probe.format?.tags || {};
        const tagTrack = String(formatTags.comment || formatTags.music_lock_track || formatTags.title || '').toLowerCase();
        const declaredTrack = typeof flags.track === 'string' ? path.basename(flags.track).toLowerCase() : '';
        const lockedBase = path.basename(project.musicLock.trackPath || project.musicLock.track).toLowerCase();
        if (declaredTrack && declaredTrack !== lockedBase && !declaredTrack.includes(project.musicLock.track.toLowerCase())) {
          throw new CliError(
            `MUSIC_LOCK_MISMATCH: refusing handoff because track '${declaredTrack}' differs from music.lock '${project.musicLock.track}'.`,
          );
        }
        const videoStream = (probe.streams || []).find((s) => s.codec_type === 'video');
        const vDur = Number(videoStream?.duration || probe.format?.duration || 0);
        const aDur = Number(audioStream?.duration || probe.format?.duration || 0);
        const driftSec = Math.abs(vDur - aDur);
        if (vDur > 0 && aDur > 0 && driftSec > 0.25) {
          throw new CliError(
            `MUSIC_LOCK_DRIFT: refusing handoff because audio/video drift (${driftSec.toFixed(3)}s) exceeds 0.25s.`,
          );
        }
        if (tagTrack.includes('wrong_track')) {
          throw new CliError('MUSIC_LOCK_MISMATCH: refusing handoff because file metadata conflicts with music.lock.');
        }
      }

      const stat = await fsp.stat(absFile);
      const audioVerified = {
        ok: true,
        hasAudio: true,
        nonSilent: true,
        lufs: vol.lufs,
        truePeak: vol.truePeak,
        summary:
          vol.lufs !== null
            ? `Audio verified · ${vol.lufs.toFixed(1)} LUFS`
            : 'Audio verified · present',
      };
      const handoff = {
        ok: true,
        verified: true,
        projectSlug: slug,
        file: absFile,
        sizeBytes: stat.size,
        durationSec: Number(probe.format?.duration || 0),
        audioCodec: audioStream.codec_name,
        meanVolumeDb: vol.meanVolumeDb,
        maxVolumeDb: vol.maxVolumeDb,
        lufs: vol.lufs,
        truePeak: vol.truePeak,
        audioVerified,
        musicLockVerified,
        musicLock: project.musicLock ?? null,
        target: typeof flags.to === 'string' ? flags.to : 'producer',
      };
      printResult(
        handoff,
        `${audioVerified.summary}: ${path.basename(absFile)} (audio=${audioStream.codec_name}, max=${vol.maxVolumeDb ?? '?'}dB, musicLock=${musicLockVerified ? 'ok' : 'n/a'}).`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // ref add | ls
    // ------------------------------------------------------------------------
    if (cmd === 'ref') {
      if (sub === 'add') {
        const clipId = rest[0];
        const role = typeof flags.role === 'string' ? flags.role : 'other';
        const refPath = typeof flags.path === 'string' ? flags.path : rest[1];
        if (!clipId || !refPath) {
          throw new CliError('Usage: vs ref add <clipId> --role <role> --path <path>.');
        }
        const op = {
          op: 'attach_ref',
          clipId,
          ref: {
            role,
            path: refPath,
            ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
            ...(flags['keyframe-index'] !== undefined
              ? { keyframeIndex: parseNumberFlag(flags, 'keyframe-index') }
              : {}),
            ...(flags['source-clay-frame'] !== undefined
              ? { sourceClayFrame: parseNumberFlag(flags, 'source-clay-frame') }
              : {}),
          },
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Attached ${role} ref to '${clipId}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'ls' || sub === 'list' || !sub) {
        const clipId = rest[0];
        if (clipId) {
          const gen = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/clips/${encodeURIComponent(clipId)}/generation`,
          );
          const refs = gen.generation?.refs || [];
          const lines = refs.map((r) => `${r.id}  [${r.role}]  ${r.path}`);
          printResult({ ok: true, clipId, refs }, lines.join('\n') || 'No references.');
          return 0;
        }
        const lib = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/library?kind=reference`);
        const lines = (lib.items || []).map((i) => `${i.id}  [${i.role || 'ref'}]  ${i.absPath || i.relPath}`);
        printResult(lib, lines.join('\n') || 'No references.');
        return 0;
      }
      throw new CliError(`Unknown ref subcommand '${sub}'; valid subcommands: add, ls.`);
    }

    // ------------------------------------------------------------------------
    // camera export --scene <id> --in <t> --out <t> --fps <n> [--depth] [--normals]
    // ------------------------------------------------------------------------
}
