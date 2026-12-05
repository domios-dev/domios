import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CliError, assertKnownFlags, parseNumberFlag, parseCoercedValue, apiFetch, buildActor, uploadLocalMediaFile, applyOpsWithConflictRules, readJsonInputSyncOrFile } from './cli-support.mjs';

export async function runTimelineCommand({ stdinText, env, flags, workspaceDir, baseUrl, cmd, sub, rest, slug, printResult, printMutation }) {
    if (cmd === 'ops' && sub === 'apply') {
      const target = rest[0];
      if (!target) throw new CliError('Usage: vs ops apply <file.json|-> [--dry-run].');
      let rawText;
      if (target === '-') {
        if (stdinText !== undefined) {
          rawText = stdinText;
        } else {
          rawText = fs.readFileSync(0, 'utf8');
        }
      } else {
        rawText = await fsp.readFile(path.resolve(target), 'utf8');
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new CliError('Ops input is not valid JSON.');
      }
      const ops = Array.isArray(parsed) ? parsed : parsed?.ops;
      if (!Array.isArray(ops) || ops.length === 0) {
        throw new CliError('Ops JSON must be a non-empty array or an object with a non-empty ops array.');
      }
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
      printMutation(
        res,
        res.dryRun
          ? `Validated ${ops.length} op(s)`
          : `Applied ${ops.length} op(s) -> rev ${res.revision} (${res.entry?.id || ''}).`,
      );
      return res.ok === false ? 1 : 0;
    }

    // ------------------------------------------------------------------------
    // effect add | ls | set | rm (Unified Between-Lanes Effect Regions)
    // ------------------------------------------------------------------------
    if (cmd === 'effect') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const regions = project.timeline?.effectRegions || [];
        const lines = regions.map(
          (r) =>
            `${r.id}  [${r.kind}]  ${r.upperClipId} -> ${r.lowerClipId}  ${r.startSec.toFixed(2)}s..${r.endSec.toFixed(2)}s  "${r.label}"`,
        );
        printResult(
          { ok: true, projectSlug: slug, revision: project.metadata.revision, effectRegions: regions },
          lines.join('\n') || 'No effect regions.',
        );
        return 0;
      }
      if (sub === 'add') {
        assertKnownFlags(
          flags,
          new Set([
            'id',
            'kind',
            'upper',
            'lower',
            'duration',
            'mode',
            'curve',
            'align',
            'opacity',
            'direction',
            'band-width',
            'angle',
            'corner',
            'size',
            'inset',
            'radius',
            'start-frame',
            'length-frames',
            'start',
            'end',
            'label',
          ]),
          'effect add',
        );
        const kind = typeof flags.kind === 'string' ? flags.kind : null;
        const upperClipId = typeof flags.upper === 'string' ? flags.upper : null;
        const lowerClipId = typeof flags.lower === 'string' ? flags.lower : null;
        if (!kind || !['reveal', 'blend', 'pip'].includes(kind) || !upperClipId || !lowerClipId) {
          throw new CliError(
            'Usage: vs effect add --kind reveal|blend|pip --upper <clipId> --lower <clipId> [--duration <s>] [--mode <m>] [--direction se|sw] [--corner tl|tr|bl|br --size 25|33] [--start-frame N --length-frames M].',
          );
        }
        const params = {};
        if (flags.duration !== undefined) params.duration = parseNumberFlag(flags, 'duration');
        if (typeof flags.mode === 'string') params.mode = flags.mode;
        if (typeof flags.curve === 'string') params.curve = flags.curve;
        if (typeof flags.align === 'string') params.align = flags.align;
        if (flags.opacity !== undefined) params.opacity = parseNumberFlag(flags, 'opacity');
        if (typeof flags.direction === 'string') params.direction = flags.direction;
        if (flags['band-width'] !== undefined) params.bandWidth = parseNumberFlag(flags, 'band-width');
        if (flags.angle !== undefined) params.angleDeg = parseNumberFlag(flags, 'angle');
        if (typeof flags.corner === 'string') params.corner = flags.corner;
        if (flags.size !== undefined) params.size = parseNumberFlag(flags, 'size');
        if (flags.inset !== undefined) params.insetPx = parseNumberFlag(flags, 'inset');
        if (flags.radius !== undefined) params.radiusPx = parseNumberFlag(flags, 'radius');
        if (flags['start-frame'] !== undefined) params.startFrame = parseNumberFlag(flags, 'start-frame');
        if (flags['length-frames'] !== undefined) params.lengthFrames = parseNumberFlag(flags, 'length-frames');

        const op = {
          op: 'add_effect_region',
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          kind,
          upperClipId,
          lowerClipId,
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
          ...(Object.keys(params).length > 0 ? { params } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const addedRegion = res.project?.timeline?.effectRegions?.at(-1);
        printMutation(
          { ...res, ...(addedRegion ? { effectRegion: addedRegion } : {}) },
          `${res.entry?.summary || `Added ${kind} effect region`} (rev ${res.revision}).`,
        );
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'set') {
        assertKnownFlags(flags, new Set(['key', 'value']), 'effect set');
        const effectId = rest[0];
        const key = typeof flags.key === 'string' ? flags.key : null;
        const rawVal = flags.value;
        if (!effectId || !key || rawVal === undefined || rawVal === true) {
          throw new CliError('Usage: vs effect set <effectId> --key <k> --value <v>.');
        }
        const value = parseCoercedValue(String(rawVal));
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_effect_param', effectId, key, value }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Updated ${key} on effect '${effectId}'`} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'rm' || sub === 'remove') {
        const effectId = rest[0];
        if (!effectId) throw new CliError('Usage: vs effect rm <effectId>.');
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'remove_effect_region', id: effectId }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Removed effect region '${effectId}'`} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      throw new CliError(`Unknown effect subcommand '${sub}'; valid subcommands: add, ls, set, rm.`);
    }

    // ------------------------------------------------------------------------
    // transition set
    // ------------------------------------------------------------------------
    if (cmd === 'transition' && sub === 'set') {
      const clipId = rest[0];
      if (!clipId) throw new CliError('Usage: vs transition set <clipId> --type <fade|crossfade|wipe|slide> --duration <sec>.');
      const edge = flags.edge === 'out' ? 'out' : 'in';
      const transition = flags.none
        ? null
        : {
            type: typeof flags.type === 'string' ? flags.type : 'crossfade',
            durationSec: parseNumberFlag(flags, 'duration', { defaultValue: 0.4 }),
            easing: typeof flags.easing === 'string' ? flags.easing : 'easeInOut',
            ...(typeof flags.direction === 'string' ? { direction: flags.direction } : {}),
          };
      const res = await applyOpsWithConflictRules({
        baseUrl,
        slug,
        ops: [{ op: 'set_transition', clipId, edge, transition }],
        flags,
        env,
      });
      printMutation(res, `Updated ${edge} transition on '${clipId}' (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // blend set
    // ------------------------------------------------------------------------
    if (cmd === 'blend' && sub === 'set') {
      const upperClipId = rest[0];
      if (!upperClipId) throw new CliError('Usage: vs blend set <upperClipId> [--mode screen] [--lower <id> --duration 0.5].');
      const ops = [];
      if (typeof flags.mode === 'string') {
        ops.push({ op: 'set_blend_mode', clipId: upperClipId, blendMode: flags.mode });
      }
      if (typeof flags.lower === 'string') {
        ops.push({
          op: 'set_blend_region',
          upperClipId,
          lowerClipId: flags.lower,
          duration: parseNumberFlag(flags, 'duration', { defaultValue: 0.5 }),
          curve: typeof flags.curve === 'string' ? flags.curve : 'easeInOut',
          align: typeof flags.align === 'string' ? flags.align : 'start',
        });
      }
      if (ops.length === 0) {
        throw new CliError('Specify --mode <blendMode> and/or --lower <lowerClipId>.');
      }
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
      printMutation(res, `Updated blend on '${upperClipId}' (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // caption / captions add | import | edit | retime
    // ------------------------------------------------------------------------
    if (cmd === 'caption' || cmd === 'captions') {
      if (sub === 'add') {
        const startSec = parseNumberFlag(flags, 'start', { required: true });
        const endSec = parseNumberFlag(flags, 'end', { required: true });
        const text = typeof flags.text === 'string' ? flags.text : rest.join(' ');
        if (!text) throw new CliError('Usage: vs caption add --start <sec> --end <sec> --text "...".');
        const op = {
          op: 'add_captions',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          replace: Boolean(flags.replace),
          cues: [
            {
              ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
              startSec,
              endSec,
              text,
              ...(typeof flags.speaker === 'string' ? { speaker: flags.speaker } : {}),
            },
          ],
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Added caption cue (${startSec}s..${endSec}s) -> rev ${res.revision}.`);
        return 0;
      }
      if (sub === 'import') {
        assertKnownFlags(flags, new Set(['track', 'language', 'label', 'format', 'replace']), 'captions import');
        const fileArg = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!fileArg) throw new CliError('Usage: vs captions import <file.srt|vtt> [--track <id>].');
        const absFile = path.resolve(fileArg);
        if (!fs.existsSync(absFile)) {
          throw new CliError(`Captions file does not exist: ${absFile}.`);
        }
        const content = await fsp.readFile(absFile, 'utf8');
        const ext = path.extname(absFile).toLowerCase();
        const format = typeof flags.format === 'string' ? flags.format : (ext === '.vtt' ? 'vtt' : 'srt');
        const op = {
          op: 'import_captions',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.language === 'string' ? { language: flags.language } : {}),
          ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
          content,
          format,
          replace: flags.replace !== false,
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const activeTrack =
          res.project?.captions?.tracks?.find((t) => t.id === (flags.track || res.project?.captions?.activeTrackId)) ??
          res.project?.captions?.tracks?.[0];
        const count = activeTrack?.cues?.length ?? 0;
        printMutation(res, `Imported ${count} caption cue(s) from '${path.basename(absFile)}' -> rev ${res.revision}.`);
        return 0;
      }
      if (sub === 'edit') {
        const cueId = rest[0];
        if (!cueId) throw new CliError('Usage: vs captions edit <cueId> [--text "..."] [--start S] [--end E] [--rm].');
        const op = {
          op: 'edit_caption',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          cueId,
          ...(typeof flags.text === 'string' ? { text: flags.text } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(flags.rm ? { remove: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated caption cue '${cueId}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'retime') {
        assertKnownFlags(flags, new Set(['track', 'start', 'end', 'shift']), 'captions retime');
        const cueId = rest[0];
        if (!cueId) throw new CliError('Usage: vs captions retime <cueId> [--start <s> --end <e> | --shift <sec>].');
        const hasStart = flags.start !== undefined;
        const hasEnd = flags.end !== undefined;
        const hasShift = flags.shift !== undefined;
        if (!hasStart && !hasEnd && !hasShift) {
          throw new CliError('Specify --start/--end or --shift <sec> for vs captions retime.');
        }
        const op = {
          op: 'retime_caption',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          cueId,
          ...(hasStart ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(hasEnd ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(hasShift ? { shiftSec: parseNumberFlag(flags, 'shift') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Retimed caption cue '${cueId}' (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown ${cmd} subcommand '${sub}'; valid subcommands: import, add, edit, retime.`);
    }

    // ------------------------------------------------------------------------
    // overlay starters | create | add | params | set | validate
    // ------------------------------------------------------------------------
    if (cmd === 'overlay') {
      if (sub === 'starters' || sub === 'ls') {
        const res = await apiFetch(baseUrl, '/api/overlays/starters');
        const lines = (res.starters || []).map((s) => `${s.id}  [${s.kind}]  "${s.name}" (${s.paramsCount} params)`);
        printResult(res, lines.join('\n') || 'No overlay starters found.');
        return 0;
      }
      if (sub === 'create') {
        assertKnownFlags(flags, new Set(['starter', 'name', 'overwrite']), 'overlay create');
        const id = rest[0];
        const starter = typeof flags.starter === 'string' ? flags.starter : null;
        if (!id || !starter) {
          throw new CliError('Usage: vs overlay create <id> --starter clean-bottom-caption|karaoke-word-highlight|title-lower-third [--name "..."].');
        }
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/overlays/create`,
          {
            method: 'POST',
            json: {
              id,
              starter,
              ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
              ...(flags.overwrite ? { overwrite: true } : {}),
            },
          },
        );
        printResult(res, `Created overlay '${res.overlayId}' from starter '${starter}' at ${res.overlayDir}.`);
        return 0;
      }
      if (sub === 'add') {
        assertKnownFlags(flags, new Set(['start', 'duration', 'track', 'name', 'clip']), 'overlay add');
        const overlayId = rest[0];
        if (!overlayId) {
          throw new CliError('Usage: vs overlay add <overlayId> [--start <s>] [--duration <s>] [--track <id>] [--name "..."].');
        }
        const manifestRes = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}/overlay.json`,
        );
        const op = {
          op: 'add_overlay',
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          overlayId,
          overlayDir: `overlays/${overlayId}`,
          manifest: manifestRes,
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const clipId = res.diff?.addedClipIds?.[0] || flags.clip || '';
        printMutation(res, `Added overlay clip '${clipId}' (${overlayId}) -> rev ${res.revision}.`);
        return 0;
      }
      if (sub === 'params') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs overlay params <clipId>.');
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const clip = (project.timeline?.clips || []).find((c) => c.id === clipId);
        if (!clip || !clip.overlay) {
          throw new CliError(`Overlay clip '${clipId}' not found in project '${slug}'.`);
        }
        const defs = clip.overlay.manifest?.params || [];
        const currentParams = clip.overlay.params || {};
        const rows = defs.map((d) => ({
          key: d.key,
          label: d.label,
          type: d.type,
          value: currentParams[d.key] !== undefined ? currentParams[d.key] : d.default,
          default: d.default,
          ...(d.group ? { group: d.group } : {}),
        }));
        const lines = rows.map(
          (r) => `${r.key} (${r.type}${r.group ? ` · ${r.group}` : ''}): ${JSON.stringify(r.value)}  [${r.label}]`,
        );
        printResult(
          { ok: true, clipId: clip.id, overlayId: clip.overlay.overlayId, params: currentParams, schema: defs, rows },
          lines.join('\n') || 'No declared overlay params.',
        );
        return 0;
      }
      if (sub === 'set') {
        assertKnownFlags(flags, new Set(['key', 'value']), 'overlay set');
        const clipId = rest[0];
        const key = typeof flags.key === 'string' ? flags.key : null;
        const rawVal = flags.value;
        if (!clipId || !key || rawVal === undefined || rawVal === true) {
          throw new CliError('Usage: vs overlay set <clipId> --key <k> --value <v>.');
        }
        const value = parseCoercedValue(String(rawVal));
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_overlay_param', clipId, key, value }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Set ${key} on '${clipId}'`} (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'validate') {
        const target = rest[0];
        if (!target) throw new CliError('Usage: vs overlay validate <overlayId|clipId>.');
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/overlays/validate`,
          { method: 'POST', json: { overlayId: target } },
        );
        const statusLabel = res.valid ? 'PASS' : 'FAIL';
        const lines = [
          `overlay validate ${target}: ${statusLabel}`,
          ...(res.errors || []).map((e) => `  - ${e}`),
        ];
        printResult(res, lines.join('\n'));
        return res.valid ? 0 : 1;
      }
      throw new CliError(`Unknown overlay subcommand '${sub}'; valid subcommands: starters, create, add, params, set, validate.`);
    }

    // ------------------------------------------------------------------------
    // slots import | queue
    // ------------------------------------------------------------------------
    if (cmd === 'slots') {
      if (sub === 'import') {
        assertKnownFlags(flags, new Set(['dry-run', 'track', 'fps']), 'slots import');
        const fileArg = rest[0];
        if (!fileArg) throw new CliError('Usage: vs slots import <edl.json> [--dry-run].');
        let parsed;
        try {
          parsed = readJsonInputSyncOrFile(fileArg, stdinText);
        } catch (err) {
          throw new CliError(`Failed to read EDL JSON from '${fileArg}': ${err.message}.`);
        }
        const shots = Array.isArray(parsed) ? parsed : parsed?.shots;
        if (!Array.isArray(shots) || shots.length === 0) {
          throw new CliError('EDL JSON must contain a non-empty shots array.');
        }
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/slots/import`,
          {
            method: 'POST',
            json: {
              shots,
              dryRun: Boolean(flags['dry-run']),
              ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
              ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
              actor: buildActor(flags, env),
            },
          },
        );
        const prefix = res.dryRun ? '[DRY-RUN] ' : '';
        printResult(
          res,
          `${prefix}Imported EDL slots: created=${res.created}, updated=${res.updated}, unchanged=${res.unchanged} (rev ${res.revision}).`,
        );
        return 0;
      }
      if (sub === 'queue') {
        assertKnownFlags(flags, new Set(['all']), 'slots queue');
        const qs = flags.all ? '?includeAll=1' : '';
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/slots/queue${qs}`);
        const lines = (res.queue || []).map(
          (q, idx) =>
            `${idx + 1}. ${q.shotId} [${q.status}] gatesReady=${q.gatesReady} passed=${q.passedGateCount} risk=${q.riskScore} (${q.gridFrames}f)`,
        );
        printResult(res, lines.join('\n') || 'No shot slots in queue.');
        return 0;
      }
      throw new CliError(`Unknown slots subcommand '${sub}'; valid subcommands: import, queue.`);
    }

    // ------------------------------------------------------------------------
    // slot set | gate | status | take add|select | hold | release
    // ------------------------------------------------------------------------
    if (cmd === 'slot') {
      if (sub === 'set') {
        assertKnownFlags(
          flags,
          new Set(['prompt', 'dialogue', 'voice-stem', 'beat-sec', 'beat-bar', 'hold-frames', 'owner-note', 'risk', 'act']),
          'slot set',
        );
        const target = rest[0];
        if (!target) {
          throw new CliError('Usage: vs slot set <shotId|clipId> [--prompt ...] [--dialogue ...] [--voice-stem ...] [--beat-sec N] [--beat-bar N] [--hold-frames N] [--owner-note "..."] [--risk N] [--act "..."].');
        }
        const op = {
          op: 'slot_set',
          shotId: target,
          ...(typeof flags.prompt === 'string' ? { prompt: flags.prompt } : {}),
          ...(typeof flags.dialogue === 'string' ? { dialogue: flags.dialogue } : {}),
          ...(typeof flags['voice-stem'] === 'string' ? { voiceStem: flags['voice-stem'] } : {}),
          ...(flags['beat-sec'] !== undefined ? { beatSec: parseNumberFlag(flags, 'beat-sec') } : {}),
          ...(flags['beat-bar'] !== undefined ? { beatBar: parseNumberFlag(flags, 'beat-bar') } : {}),
          ...(flags['hold-frames'] !== undefined ? { holdFrames: parseNumberFlag(flags, 'hold-frames') } : {}),
          ...(typeof flags['owner-note'] === 'string' ? { ownerNote: flags['owner-note'] } : {}),
          ...(flags.risk !== undefined ? { riskScore: parseNumberFlag(flags, 'risk') } : {}),
          ...(typeof flags.act === 'string' ? { act: flags.act } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated shot slot '${target}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'gate') {
        assertKnownFlags(flags, new Set(['gate', 'verdict']), 'slot gate');
        const target = rest[0];
        const gate = typeof flags.gate === 'string' ? flags.gate : null;
        const verdict = typeof flags.verdict === 'string' ? flags.verdict : null;
        if (!target || !gate || !verdict) {
          throw new CliError('Usage: vs slot gate <shotId|clipId> --gate <name> --verdict <v>.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'slot_gate', shotId: target, gate, verdict }],
          flags,
          env,
        });
        printMutation(res, `Set gate '${gate}=${verdict}' on shot slot '${target}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'status') {
        const target = rest[0];
        const status = rest[1] || (typeof flags.status === 'string' ? flags.status : null);
        if (!target || !status) {
          throw new CliError('Usage: vs slot status <shotId|clipId> <status>.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'slot_status', shotId: target, status }],
          flags,
          env,
        });
        printMutation(res, `Set shot slot '${target}' status to '${status}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'take') {
        const takeSub = rest[0];
        if (takeSub === 'add') {
          assertKnownFlags(flags, new Set(['file', 'id', 'seed', 'engine', 'recipe', 'label', 'note']), 'slot take add');
          const target = rest[1];
          const rawFile = typeof flags.file === 'string' ? flags.file : null;
          if (!target || !rawFile) {
            throw new CliError('Usage: vs slot take add <shotId|clipId> --file <path> [--id t1] [--seed N] [--engine <id>] [--recipe <id>].');
          }
          let takeRelPath = rawFile.replace(/\\/g, '/');
          if (path.isAbsolute(rawFile)) {
            const relFromWs = path.relative(workspaceDir, rawFile);
            if (!relFromWs.startsWith('..') && !path.isAbsolute(relFromWs)) {
              takeRelPath = relFromWs.replace(/\\/g, '/');
            } else {
              const uploaded = await uploadLocalMediaFile({ baseUrl, slug, filePath: rawFile, kind: 'generated' });
              takeRelPath = uploaded.asset.relPath;
            }
          }
          const op = {
            op: 'slot_take_add',
            shotId: target,
            path: takeRelPath,
            ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
            ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
            ...(flags.seed !== undefined ? { seed: parseNumberFlag(flags, 'seed') } : {}),
            ...(typeof flags.engine === 'string' ? { engineId: flags.engine } : {}),
            ...(typeof flags.recipe === 'string' ? { recipeId: flags.recipe } : {}),
            ...(typeof flags.note === 'string' ? { note: flags.note } : {}),
          };
          const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
          printMutation(res, `Appended take to shot slot '${target}' (rev ${res.revision}).`);
          return 0;
        }
        if (takeSub === 'select') {
          const target = rest[1];
          const takeId = rest[2];
          if (!target || !takeId) {
            throw new CliError('Usage: vs slot take select <shotId|clipId> <takeId>.');
          }
          const res = await applyOpsWithConflictRules({
            baseUrl,
            slug,
            ops: [{ op: 'slot_take_select', shotId: target, takeId }],
            flags,
            env,
          });
          printMutation(res, `Selected take '${takeId}' on shot slot '${target}' (rev ${res.revision}).`);
          return 0;
        }
        throw new CliError(`Unknown slot take subcommand '${takeSub}'; valid subcommands: add, select.`);
      }
      if (sub === 'hold') {
        assertKnownFlags(flags, new Set(['reason', 'owner-note']), 'slot hold');
        const target = rest[0];
        const reason = typeof flags.reason === 'string' ? flags.reason : rest.slice(1).join(' ').trim();
        if (!target || !reason) {
          throw new CliError('Usage: vs slot hold <shotId|clipId> --reason "...".');
        }
        const op = {
          op: 'slot_hold',
          shotId: target,
          reason,
          ...(typeof flags['owner-note'] === 'string' ? { ownerNote: flags['owner-note'] } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `${res.entry?.summary || `Put shot '${target}' on HOLD`} (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'release') {
        assertKnownFlags(flags, new Set(['status']), 'slot release');
        const target = rest[0];
        if (!target) {
          throw new CliError('Usage: vs slot release <shotId|clipId> [--status take_qa].');
        }
        const status = typeof flags.status === 'string' ? flags.status : 'take_qa';
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'slot_release', shotId: target, status }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Released HOLD on shot '${target}'`} (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown slot subcommand '${sub}'; valid subcommands: set, gate, status, take, hold, release.`);
    }

    // ------------------------------------------------------------------------
    // rough-cut export [--out <path>] [--no-wait]
    // ------------------------------------------------------------------------
}
