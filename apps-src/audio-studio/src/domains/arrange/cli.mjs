import { warnNondeterministic } from '../../shared/plugin-warning.mjs';
import { readFileSync } from 'node:fs';
import { autoNoun } from './auto-cli.mjs';

function strFlag(flags, key) {
  const v = flags?.[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[v.length - 1]);
  return undefined;
}

function strFlags(flags, key) {
  const value = flags?.[key];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.map(String);
  return [];
}

function boolFlag(flags, key) {
  const v = flags?.[key];
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  return undefined;
}

function formatDecimal(n, maxDecimals = 4) {
  const cleaned = Math.abs(n) < 1e-9 ? 0 : Math.round(n * 1e6) / 1e6;
  if (Math.abs(cleaned - Math.round(cleaned)) < 1e-9) return String(Math.round(cleaned));
  return Number(cleaned.toFixed(maxDecimals)).toString();
}

function formatBarBeat(beats, sig = [4, 4]) {
  const bpb = sig[0] || 4;
  const safe = Math.abs(beats) < 1e-9 ? 0 : Math.round(beats * 1e6) / 1e6;
  const barIdx = Math.floor((safe + 1e-9) / bpb);
  const beat = Math.round((safe - barIdx * bpb + 1) * 1e6) / 1e6;
  return `${barIdx + 1}:${formatDecimal(beat)}`;
}

function formatDuration(beats, sig = [4, 4]) {
  const bpb = sig[0] || 4;
  if (beats > 1e-9) {
    const bars = beats / bpb;
    const rounded = Math.round(bars);
    if (rounded >= 1 && Math.abs(bars - rounded) < 1e-9) return `${rounded}bar`;
  }
  return `${formatDecimal(beats)}b`;
}

function formatSelectionLabel(sel, sig = [4, 4]) {
  if (!sel || typeof sel !== 'object') return '';
  switch (sel.kind) {
    case 'time_range': {
      const s = formatBarBeat(sel.startBeat, sig);
      const e = formatBarBeat(sel.endBeat, sig);
      const lanes = Array.isArray(sel.laneIds) && sel.laneIds.length > 0 ? ` ${sel.laneIds.join(',')}` : '';
      return `bars ${s}..${e}${lanes}`;
    }
    case 'notes': {
      const notes = Array.isArray(sel.noteIds) ? sel.noteIds.join(',') : '';
      return `${sel.patternId} notes ${notes}${sel.clipId ? ` (via ${sel.clipId})` : ''}`;
    }
    case 'clip':
      return sel.clipId;
    case 'spectrogram_region': {
      const hz = (v) => (Math.abs(v - Math.round(v)) < 1e-9 ? `${Math.round(v)}Hz` : `${formatDecimal(v, 2)}Hz`);
      return `${sel.sampleId} ${Number(sel.startSec).toFixed(3)}s..${Number(sel.endSec).toFixed(3)}s ${hz(sel.lowHz)}..${hz(sel.highHz)}`;
    }
    case 'sample_range':
      return `${sel.sampleId} ${Number(sel.startSec).toFixed(3)}s..${Number(sel.endSec).toFixed(3)}s`;
    case 'item':
      return sel.targetId;
    default:
      return String(sel.kind ?? '');
  }
}

function parsePositionOrBeats(raw, sig = [4, 4], api) {
  const bpb = sig[0] || 4;
  if (typeof raw !== 'string' || !raw.trim()) api.fail('Position value is required.', 2);
  const s = raw.trim();
  const posStr = s.startsWith('@') ? s.slice(1) : s;
  const m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(posStr);
  if (m) {
    const bar = Number(m[1]);
    const beat = Number(m[2]);
    if (bar < 1 || beat < 1 || beat >= bpb + 1) {
      api.fail(`Position "${raw}" is out of range for ${sig[0]}/${sig[1]}.`, 2);
    }
    return (bar - 1) * bpb + (beat - 1);
  }
  const num = Number(s);
  if (!Number.isFinite(num)) {
    api.fail(`Invalid position "${raw}"; expected @<bar>:<beat> or beat number.`, 2);
  }
  return num;
}

function parseDurationOrBeats(raw, sig = [4, 4], api) {
  const bpb = sig[0] || 4;
  if (typeof raw !== 'string' || !raw.trim()) api.fail('Duration value is required.', 2);
  const s = raw.trim();
  const m = /^(-?\d+(?:\.\d+)?)(bar|b)$/.exec(s);
  if (m) {
    const val = Number(m[1]);
    return m[2] === 'bar' ? val * bpb : val;
  }
  const num = Number(s);
  if (!Number.isFinite(num)) {
    api.fail(`Invalid duration "${raw}"; expected <n>bar, <n>b, or beat number.`, 2);
  }
  return num;
}

function parseDbFlag(raw, api) {
  const cleaned = String(raw).replace(/dB$/i, '');
  const val = Number(cleaned);
  if (!Number.isFinite(val)) api.fail(`Invalid gain "${raw}".`, 2);
  return val;
}

function parseEqFlag(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const stripped = s.replace(/dB$/i, '');
  const parts = stripped.split('/');
  if (parts.length !== 3) {
    api.fail(`Invalid --eq "${raw}"; expected <low>/<mid>/<high> (e.g. 0/-3/+2) or off.`, 2);
  }
  const vals = parts.map((p) => Number(p.replace(/dB$/i, '')));
  if (vals.some((v) => !Number.isFinite(v))) {
    api.fail(`Invalid --eq "${raw}"; expected numeric dB values.`, 2);
  }
  if (vals.every((v) => Math.abs(v) <= 1e-9)) return null;
  return { lowDb: vals[0], midDb: vals[1], highDb: vals[2] };
}

function parseHpfFlag(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const m = /^([+-]?\d+(?:\.\d+)?)(kHz|Hz)?$/i.exec(s);
  if (!m) api.fail(`Invalid --hpf "${raw}"; expected <Hz> (20..1000) or off.`, 2);
  let hz = Number(m[1]);
  if (m[2] && m[2].toLowerCase() === 'khz') hz *= 1000;
  if (!Number.isFinite(hz)) api.fail(`Invalid --hpf "${raw}".`, 2);
  return hz;
}

function parseCompFlag(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const parts = s.split(':');
  if (parts.length !== 2 && parts.length !== 4) {
    api.fail(`Invalid --comp "${raw}"; expected <thr>:<ratio>[:<attMs>:<relMs>] or off.`, 2);
  }
  const thresholdDb = Number(parts[0].replace(/dB$/i, ''));
  const ratio = Number(parts[1]);
  if (!Number.isFinite(thresholdDb) || !Number.isFinite(ratio)) {
    api.fail(`Invalid --comp "${raw}".`, 2);
  }
  if (parts.length === 2) return { thresholdDb, ratio };
  const attackMs = Number(parts[2].replace(/ms$/i, ''));
  const releaseMs = Number(parts[3].replace(/ms$/i, ''));
  if (!Number.isFinite(attackMs) || !Number.isFinite(releaseMs)) {
    api.fail(`Invalid --comp "${raw}".`, 2);
  }
  return { thresholdDb, ratio, attackMs, releaseMs };
}

function parseHzFlag(raw, label, api) {
  const m = /^([+-]?\d+(?:\.\d+)?)(kHz|Hz)?$/i.exec(String(raw).trim());
  if (!m) api.fail(`Invalid ${label} frequency "${raw}".`, 2);
  let hz = Number(m[1]);
  if (m[2] && m[2].toLowerCase() === 'khz') hz *= 1000;
  if (!Number.isFinite(hz)) api.fail(`Invalid ${label} frequency "${raw}".`, 2);
  return hz;
}

function parseDriveFlag(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const parts = s.split(':');
  if (parts.length < 2 || parts.length > 4) {
    api.fail(`Invalid --drive "${raw}"; expected <tanh|hard|fold|crush>:<amount>[:<toneHz>][:x<ds>] or off.`, 2);
  }
  const mode = parts[0].toLowerCase();
  if (!['tanh', 'hard', 'fold', 'crush'].includes(mode)) {
    api.fail(`Invalid --drive mode "${parts[0]}"; expected tanh, hard, fold, or crush.`, 2);
  }
  const amount = Number(parts[1]);
  if (!Number.isFinite(amount)) api.fail(`Invalid --drive amount "${parts[1]}".`, 2);

  const out = { mode, amount };
  for (let i = 2; i < parts.length; i++) {
    const tok = parts[i].trim();
    const dsMatch = /^(?:x(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)x)$/i.exec(tok);
    if (dsMatch) {
      if (mode !== 'crush') api.fail(`Downsample "${tok}" is only valid for crush mode.`, 2);
      const ds = Number(dsMatch[1] ?? dsMatch[2]);
      if (!Number.isFinite(ds)) api.fail(`Invalid crush downsample "${tok}".`, 2);
      if (ds > 1) out.downsample = ds;
      continue;
    }
    if (mode === 'crush' && out.downsample === undefined && /^[+-]?\d+(?:\.\d+)?$/.test(tok)) {
      const n = Number(tok);
      if (n >= 1 && n <= 64) {
        if (n > 1) out.downsample = n;
        continue;
      }
    }
    out.toneHz = parseHzFlag(tok, '--drive tone', api);
  }
  return out;
}

function parseFilterFlag(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const parts = s.split(':');
  if (parts.length !== 3) {
    api.fail(`Invalid --filter "${raw}"; expected <lp|hp|bp>:<cutoffHz>:<res 0..1> or off.`, 2);
  }
  const mode = parts[0].toLowerCase();
  if (!['lp', 'hp', 'bp'].includes(mode)) {
    api.fail(`Invalid --filter mode "${parts[0]}"; expected lp, hp, or bp.`, 2);
  }
  const cutoffHz = parseHzFlag(parts[1], '--filter cutoff', api);
  const res = Number(parts[2]);
  if (!Number.isFinite(res)) api.fail(`Invalid --filter resonance "${parts[2]}".`, 2);
  return { mode, cutoffHz, res };
}

function formatDriveShort(drive) {
  let out = `${drive.mode}:${formatDecimal(drive.amount, 2)}`;
  if (drive.toneHz !== undefined) out += `:${formatDecimal(drive.toneHz, 2)}Hz`;
  if (drive.mode === 'crush' && drive.downsample !== undefined && drive.downsample > 1) {
    out += `:x${formatDecimal(drive.downsample, 2)}`;
  }
  return out;
}

function formatFilterShort(filter) {
  return `${filter.mode}:${formatDecimal(filter.cutoffHz, 2)}Hz:${formatDecimal(filter.res, 2)}`;
}

function formatEqShort(eq) {
  const f = (v) => (v > 0 ? `+${formatDecimal(v, 2)}` : formatDecimal(v, 2));
  return `${f(eq.lowDb)}/${f(eq.midDb)}/${f(eq.highDb)}dB`;
}

function formatCompShort(comp) {
  const att = comp.attackMs ?? 10;
  const rel = comp.releaseMs ?? 120;
  if (Math.abs(att - 10) <= 1e-9 && Math.abs(rel - 120) <= 1e-9) {
    return `${formatDecimal(comp.thresholdDb, 2)}:${formatDecimal(comp.ratio, 2)}`;
  }
  return `${formatDecimal(comp.thresholdDb, 2)}:${formatDecimal(comp.ratio, 2)}:${formatDecimal(att, 2)}:${formatDecimal(rel, 2)}`;
}

function readInputFileOrStdin(pathArg) {
  if (!pathArg || pathArg === '-') {
    return readFileSync(0, 'utf8');
  }
  return readFileSync(pathArg, 'utf8');
}

function formatRefusalHuman(r) {
  const loc =
    r.line != null && r.col != null
      ? `line ${r.line}, col ${r.col}${r.id ? ` (${r.id})` : ''}`
      : r.id
        ? `(${r.id})`
        : 'apply';
  return `${loc}: ${r.rule} — ${r.message}`;
}

export default {
  nouns: {
    arrange: {
      summary: 'Read and edit the project arrangement in two-way text form',
      verbs: {
        default: {
          summary: 'Print the arrangement text',
          usage:
            'aus arrange [--detail overview|arrangement|full] [--bars a..b] [--lane id[,id]] [--pattern id] [--section id] [--page n] [--max-lines n] [--max-chars n] [--no-degrade] [--json]',
          examples: [
            'aus arrange --detail overview',
            'aus arrange --detail full --bars 1..9 --max-lines 80',
            'aus arrange --pattern pat1',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const params = new URLSearchParams();
            for (const [flag, param] of [
              ['detail', 'detail'],
              ['bars', 'bars'],
              ['lane', 'lane'],
              ['pattern', 'pattern'],
              ['section', 'section'],
              ['page', 'page'],
              ['max-lines', 'max_lines'],
              ['max-chars', 'max_chars'],
            ]) {
              const v = strFlag(args.flags, flag);
              if (v !== undefined) params.set(param, v);
            }
            if (boolFlag(args.flags, 'no-degrade')) {
              params.set('no_degrade', '1');
            }
            if (api.json) {
              params.set('format', 'json');
            }
            const qs = params.toString();
            const path = `projects/${encodeURIComponent(slug)}/text/arrangement${qs ? `?${qs}` : ''}`;
            try {
              if (api.json) {
                const res = await api.get(path);
                api.print(res, res.text ?? '');
              } else {
                const text = await api.getText(path);
                api.print({ text }, text);
              }
            } catch (err) {
              const status = err?.status;
              const body = err?.body;
              const msg = body?.message ?? err?.message ?? 'Failed to read arrangement.';
              if (body?.error === 'budget_exceeded' || status === 422 || /exceeding budget|budget_exceeded/i.test(msg)) {
                api.fail(msg, 2);
              }
              api.fail(msg, status === 404 ? 1 : err?.exitCode ?? 2);
            }
          },
        },

        show: {
          summary: 'Print one element and everything it owns',
          usage: 'aus arrange show <id> [--max-lines n] [--max-chars n] [--no-degrade] [--json]',
          examples: ['aus arrange show lane1', 'aus arrange show pat1', 'aus arrange show clip2'],
          async run(args, api) {
            const slug = api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Element id is required: aus arrange show <id>.', 2);
            const params = new URLSearchParams({ show: id });
            for (const [flag, param] of [
              ['max-lines', 'max_lines'],
              ['max-chars', 'max_chars'],
            ]) {
              const v = strFlag(args.flags, flag);
              if (v !== undefined) params.set(param, v);
            }
            if (boolFlag(args.flags, 'no-degrade')) params.set('no_degrade', '1');
            if (api.json) params.set('format', 'json');
            const path = `projects/${encodeURIComponent(slug)}/text/arrangement?${params.toString()}`;
            try {
              if (api.json) {
                const res = await api.get(path);
                api.print(res, res.text ?? '');
              } else {
                const text = await api.getText(path);
                api.print({ text }, text);
              }
            } catch (err) {
              const body = err?.body;
              if (body?.error === 'budget_exceeded') {
                api.fail(body.message, 2);
              }
              api.fail(body?.message ?? err?.message ?? `Element "${id}" not found.`, 1);
            }
          },
        },

        apply: {
          summary:
            'Apply an edited arrangement text file (or stdin "-") atomically. **Elements printed in the window and left OUT of the submission are DELETED** (patch apply `aus instrument apply` is the opposite: omitted lines stay unchanged).',
          usage:
            'aus arrange apply <file|-> [--dry-run] [--expect-rev N] [--allow-outside] [--note "<summary>"] [--json]\n**Elements printed in the window and left OUT of the submission are DELETED.** (Patch apply `aus instrument apply` is the opposite: omitted lines stay unchanged.)',
          examples: [
            'aus arrange apply edit.txt --dry-run',
            'aus arrange apply edit.txt --expect-rev 42 --note "Dropped Drums by 3 dB in the chorus"',
            'cat edit.txt | aus arrange apply -',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const fileArg = args._[0];
            if (!fileArg) api.fail('Input file or "-" is required: aus arrange apply <file|->.', 2);

            let text;
            try {
              text = readInputFileOrStdin(fileArg);
            } catch (err) {
              api.fail(`Could not read "${fileArg}": ${err.message}`, 2);
            }

            const dryRun = Boolean(boolFlag(args.flags, 'dry-run'));
            const allowOutside = Boolean(boolFlag(args.flags, 'allow-outside'));
            const expectRevRaw = strFlag(args.flags, 'expect-rev');
            const expectedRevision = expectRevRaw !== undefined ? Number(expectRevRaw) : undefined;
            if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
              api.fail(`Invalid --expect-rev "${expectRevRaw}".`, 2);
            }
            const note = strFlag(args.flags, 'note')?.trim() || undefined;

            try {
              const res = await api.post(`projects/${encodeURIComponent(slug)}/text/arrangement/apply`, {
                text,
                dryRun,
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                allowOutside,
                ...(note ? { note } : {}),
                ...(api.actor ? { actor: api.actor } : {}),
              });

              const human = () => {
                if (res.dryRun) {
                  const lines = [
                    `dry-run at rev ${res.revision}: ${res.applied} ${res.applied === 1 ? 'op' : 'ops'}`,
                  ];
                  for (const desc of res.descriptions ?? []) {
                    lines.push(`  ${desc}`);
                  }
                  return lines.join('\n');
                }
                if (res.applied === 0) {
                  return `no changes at rev ${res.revision}`;
                }
                const prevRev = res.previousRevision ?? res.revision - 1;
                return `applied ${res.applied} ${res.applied === 1 ? 'op' : 'ops'} at rev ${prevRev} → ${res.revision}`;
              };

              api.print(res, human);
            } catch (err) {
              const body = err?.body;
              if (body?.refusals && Array.isArray(body.refusals)) {
                if (api.json) {
                  api.print(body);
                  api.fail(formatRefusalHuman(body.refusals[0]), 1);
                }
                const msg = body.refusals.map(formatRefusalHuman).join('\n');
                api.fail(msg, 1);
              }
              if (err?.status === 409 && body?.currentRevision !== undefined) {
                api.fail(`project changed (rev ${body.currentRevision}), re-read with aus status`, 1);
              }
              api.fail(body?.message ?? err?.message ?? 'Apply refused.', 1);
            }
          },
        },
      },
    },

    lane: {
      summary: 'Manage arrangement lanes',
      verbs: {
        ls: {
          summary: 'List lanes in the project',
          usage: 'aus lane ls [--json]',
          examples: ['aus lane ls', 'aus lane ls --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const human = () => {
              if (!doc.lanes.length) return 'No lanes.';
              return doc.lanes
                .map((l) => {
                  const parts = [l.id, `"${l.name}"`, l.kind, `stem=${l.stem}`];
                  if (l.instrumentId) parts.push(`inst=${l.instrumentId}`);
                  if (l.gainDb) parts.push(`gain=${l.gainDb}dB`);
                  if (l.pan) parts.push(`pan=${l.pan}`);
                  if (l.mute) parts.push('mute');
                  if (l.solo) parts.push('solo');
                  if (l.eq) parts.push(`eq=${formatEqShort(l.eq)}`);
                  if (l.hpfHz !== undefined) parts.push(`hpf=${formatDecimal(l.hpfHz, 2)}`);
                  if (l.drive) parts.push(`drive=${formatDriveShort(l.drive)}`);
                  if (l.filter) parts.push(`filter=${formatFilterShort(l.filter)}`);
                  if (l.comp) parts.push(`comp=${formatCompShort(l.comp)}`);
                  return parts.join(' ');
                })
                .join('\n');
            };
            api.print(doc.lanes, human);
          },
        },

        add: {
          summary: 'Add a new lane',
          usage:
            'aus lane add <name> --kind instrument|audio [--inst <insId>] [--gain <dB>] [--pan <n>] [--mute] [--solo] [--stem <stem>] [--eq <l/m/h>] [--hpf <Hz>] [--drive <mode:amt[:tone]>] [--filter <lp|hp|bp:Hz:res>] [--comp <thr:ratio[:att:rel]>] [--dry-run]',
          examples: [
            'aus lane add "Lead Vox" --kind audio',
            'aus lane add "Bass" --kind instrument --inst ins1 --gain -3dB',
          ],
          async run(args, api) {
            api.requireProject();
            const name = args._[0] ?? strFlag(args.flags, 'name');
            const kind = strFlag(args.flags, 'kind');
            if (!name) api.fail('Lane name is required: aus lane add <name> --kind instrument|audio.', 2);
            if (kind !== 'instrument' && kind !== 'audio') {
              api.fail('--kind must be "instrument" or "audio".', 2);
            }
            const op = { op: 'lane.add', name, kind };
            const inst = strFlag(args.flags, 'inst');
            if (inst !== undefined) op.instrumentId = inst;
            const gain = strFlag(args.flags, 'gain');
            if (gain !== undefined) op.gainDb = parseDbFlag(gain, api);
            const pan = strFlag(args.flags, 'pan');
            if (pan !== undefined) op.pan = Number(pan);
            const mute = boolFlag(args.flags, 'mute');
            if (mute !== undefined) op.mute = mute;
            const solo = boolFlag(args.flags, 'solo');
            if (solo !== undefined) op.solo = solo;
            const stem = strFlag(args.flags, 'stem');
            if (stem !== undefined) op.stem = stem;
            const eq = strFlag(args.flags, 'eq');
            if (eq !== undefined) {
              const parsed = parseEqFlag(eq, api);
              if (parsed !== null) op.eq = parsed;
            }
            const hpf = strFlag(args.flags, 'hpf');
            if (hpf !== undefined) {
              const parsed = parseHpfFlag(hpf, api);
              if (parsed !== null) op.hpfHz = parsed;
            }
            const drive = strFlag(args.flags, 'drive');
            if (drive !== undefined) {
              const parsed = parseDriveFlag(drive, api);
              if (parsed !== null) op.drive = parsed;
            }
            const filter = strFlag(args.flags, 'filter');
            if (filter !== undefined) {
              const parsed = parseFilterFlag(filter, api);
              if (parsed !== null) op.filter = parsed;
            }
            const comp = strFlag(args.flags, 'comp');
            if (comp !== undefined) {
              const parsed = parseCompFlag(comp, api);
              if (parsed !== null) op.comp = parsed;
            }

            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            const newId = res.diff?.added?.[0] ?? Object.values(res.newIds ?? {})[0] ?? '';
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}added lane ${newId} at rev ${res.revision}`);
          },
        },

        set: {
          summary: 'Update a lane (including channel strip eq/hpf/drive/filter/comp)',
          usage:
            'aus lane set <id> [--name <name>] [--inst <insId|none>] [--gain <dB>] [--pan <n>] [--mute true|false] [--solo true|false] [--stem <stem>] [--index <n>] [--eq <l/m/h|off>] [--hpf <Hz|off>] [--drive <mode:amt[:tone]|off>] [--filter <lp|hp|bp:Hz:res|off>] [--comp <thr:ratio[:att:rel]|off>] [--chorus <rateHz:depthMs:mix|off>] [--send reverb:<0..1>|delay:<0..1>] [--duck <srcLaneId>:<depth>:<releaseMs>|off] [--insert <slot>:wam:<id>|<slot>:off] [--insert-param <slot>.<param>=<value>] [--dry-run] [--json]',
          examples: [
            'aus lane set lane1 --gain -6dB --mute true',
            'aus lane set lane2 --hpf 120 --eq 0/-3/+2',
            'aus lane set lane2 --drive tanh:0.5:4000Hz --filter lp:240Hz:0.65',
            'aus lane set lane1 --comp -24:3:10:120',
            'aus lane set lane1 --chorus 0.8:5:0.35',
          ],
          async run(args, api) {
            api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Lane id is required: aus lane set <id> ...', 2);
            const op = { op: 'lane.set', id };
            const name = strFlag(args.flags, 'name');
            if (name !== undefined) op.name = name;
            const inst = strFlag(args.flags, 'inst');
            if (inst !== undefined) op.instrumentId = inst === 'none' || inst === '' ? null : inst;
            const gain = strFlag(args.flags, 'gain');
            if (gain !== undefined) op.gainDb = parseDbFlag(gain, api);
            const pan = strFlag(args.flags, 'pan');
            if (pan !== undefined) op.pan = Number(pan);
            const mute = boolFlag(args.flags, 'mute');
            if (mute !== undefined) op.mute = mute;
            const solo = boolFlag(args.flags, 'solo');
            if (solo !== undefined) op.solo = solo;
            const stem = strFlag(args.flags, 'stem');
            if (stem !== undefined) op.stem = stem;
            const index = strFlag(args.flags, 'index');
            if (index !== undefined) op.index = Number(index);
            const eq = strFlag(args.flags, 'eq');
            if (eq !== undefined) op.eq = parseEqFlag(eq, api);
            const hpf = strFlag(args.flags, 'hpf');
            if (hpf !== undefined) op.hpfHz = parseHpfFlag(hpf, api);
            const drive = strFlag(args.flags, 'drive');
            if (drive !== undefined) op.drive = parseDriveFlag(drive, api);
            const filter = strFlag(args.flags, 'filter');
            if (filter !== undefined) op.filter = parseFilterFlag(filter, api);
            const chorus = strFlag(args.flags, 'chorus');
            if (chorus !== undefined) {
              if (chorus.toLowerCase() === 'off') op.chorus = null;
              else {
                const values = chorus.split(':').map(Number);
                if (values.length !== 3 || values.some((v) => !Number.isFinite(v)) || values[0] < 0.01 || values[0] > 8 || values[1] < 0 || values[1] > 20 || values[2] < 0 || values[2] > 1) api.fail('Invalid chorus; expected <rateHz 0.01..8>:<depthMs 0..20>:<mix 0..1> or off.', 2);
                op.chorus = { rateHz: values[0], depthMs: values[1], mix: values[2] };
              }
            }
            const comp = strFlag(args.flags, 'comp');
            if (comp !== undefined) op.comp = parseCompFlag(comp, api);
            const sends = strFlags(args.flags, 'send').flatMap((value) => value.split(','));
            if (sends.length > 0) {
              op.sends = {};
              for (const send of sends) {
                const m=/^(reverb|delay):([0-9]*\.?[0-9]+)$/.exec(send.trim());
                if(!m || Number(m[2])<0 || Number(m[2])>1) api.fail('--send expects reverb:<0..1> or delay:<0..1>.',2);
                op.sends[m[1]]=Number(m[2]);
              }
            }
            const duck = strFlag(args.flags, 'duck');
            if (duck !== undefined) {
              if(duck==='off') op.duck=null;
              else { const m=/^([^:]+):([0-9]*\.?[0-9]+):([0-9]*\.?[0-9]+)$/.exec(duck); if(!m) api.fail('--duck expects <sourceLaneId>:<depth 0..1>:<releaseMs>.',2); op.duck={sourceLaneId:m[1],depth:Number(m[2]),releaseMs:Number(m[3])}; }
            }

            const insert = strFlag(args.flags, 'insert');
            if (insert !== undefined) {
              const match = /^(\d+):(?:(wam):([^:]+)|off)$/.exec(insert);
              if (!match) api.fail('--insert expects <slot>:wam:<id> or <slot>:off.', 2);
              const slot = Number(match[1]);
              let plugin = null;
              if (match[2]) {
                const [id, version] = match[3].split('@');
                const result = await api.get(`plugins/${encodeURIComponent(id)}`);
                const matches = result.plugins.filter((p) => p.descriptor.kind === 'effect' && (!version || p.pin.version === version));
                if (matches.length !== 1) api.fail('Select one installed effect plugin version using id@version.', 2);
                warnNondeterministic(api, matches[0].descriptor);
                plugin = matches[0].pin;
              }
              op.insert = { slot, plugin };
            }
            const insertParam = strFlag(args.flags, 'insert-param');
            if (insertParam !== undefined) {
              const match = /^(\d+)\.([^=]+)=(.+)$/.exec(insertParam);
              if (!match || !Number.isFinite(Number(match[3]))) api.fail('--insert-param expects <slot>.<param>=<number>.', 2);
              op.insertParam = { slot: Number(match[1]), param: match[2], value: Number(match[3]) };
            }
            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => res.dryRun
              ? `dry-run: updated ${id} at rev ${res.revision}`
              : res.applied === 0
                ? `no change to ${id} at rev ${res.revision}`
                : `updated ${id} at rev ${res.revision}`);
          },
        },

        rm: {
          summary: 'Remove an empty lane',
          usage: 'aus lane rm <id> [--dry-run]',
          examples: ['aus lane rm lane3'],
          async run(args, api) {
            api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Lane id is required: aus lane rm <id>.', 2);
            const res = await api.ops([{ op: 'lane.rm', id }], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}removed ${id} at rev ${res.revision}`);
          },
        },
      },
    },

    clip: {
      summary: 'Manage clips on arrangement lanes',
      verbs: {
        ls: {
          summary: 'List clips',
          usage: 'aus clip ls [--lane <laneId>] [--json]',
          examples: ['aus clip ls', 'aus clip ls --lane lane1'],
          async run(args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const laneFilter = strFlag(args.flags, 'lane');
            const clips = laneFilter ? doc.clips.filter((c) => c.laneId === laneFilter) : doc.clips;
            const sig = doc.tempo?.sig ?? [4, 4];
            const human = () => {
              if (!clips.length) return 'No clips.';
              return clips
                .map((c) => {
                  const src =
                    c.source.kind === 'pattern'
                      ? `pat=${c.source.patternId}`
                      : `smp=${c.source.sampleId}${c.source.sliceId ? `:${c.source.sliceId}` : ''}`;
                  const parts = [
                    c.id,
                    c.laneId,
                    src,
                    `@${formatBarBeat(c.startBeat, sig)}`,
                    `len=${formatDuration(c.lengthBeats, sig)}`,
                  ];
                  if (c.offsetBeats) parts.push(`offset=${formatDuration(c.offsetBeats, sig)}`);
                  if (c.loop) parts.push('loop');
                  if (c.gainDb) parts.push(`gain=${c.gainDb}dB`);
                  return parts.join(' ');
                })
                .join('\n');
            };
            api.print(clips, human);
          },
        },

        add: {
          summary: 'Add a clip to a lane',
          usage:
            'aus clip add --lane <laneId> (--pat <patId> | --smp <smpId[:slcId]> [--slice <slcId>]) --at <[@]bar:beat|beats> --len <dur|beats> [--offset <dur|beats>] [--loop] [--gain <dB>] [--dry-run]',
          examples: [
            'aus clip add --lane lane1 --pat pat1 --at 1:1 --len 4bar --loop',
            'aus clip add --lane lane2 --smp smp2:slc1 --at 4:1 --len 0.5b',
            'aus clip add --lane lane2 --smp smp3 --at @5:1 --len 8bar',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sig = doc.tempo?.sig ?? [4, 4];

            const laneId = strFlag(args.flags, 'lane');
            if (!laneId) api.fail('--lane <laneId> is required.', 2);

            const patId = strFlag(args.flags, 'pat') ?? strFlag(args.flags, 'pattern');
            const smpRaw = strFlag(args.flags, 'smp') ?? strFlag(args.flags, 'sample');
            const sliceFlag = strFlag(args.flags, 'slice');

            let source;
            if (patId) {
              source = { kind: 'pattern', patternId: patId };
            } else if (smpRaw) {
              const [sampleId, inlineSlice] = smpRaw.split(':');
              const sliceId = sliceFlag ?? inlineSlice;
              source = sliceId
                ? { kind: 'sample', sampleId, sliceId }
                : { kind: 'sample', sampleId };
            } else {
              api.fail('Either --pat <patId> or --smp <smpId> is required.', 2);
            }

            const atRaw = strFlag(args.flags, 'at') ?? strFlag(args.flags, 'start');
            const lenRaw = strFlag(args.flags, 'len') ?? strFlag(args.flags, 'length');
            if (!atRaw || !lenRaw) api.fail('--at and --len are required.', 2);

            const op = {
              op: 'clip.add',
              laneId,
              source,
              startBeat: parsePositionOrBeats(atRaw, sig, api),
              lengthBeats: parseDurationOrBeats(lenRaw, sig, api),
            };
            const offsetRaw = strFlag(args.flags, 'offset');
            if (offsetRaw !== undefined) op.offsetBeats = parseDurationOrBeats(offsetRaw, sig, api);
            const loop = boolFlag(args.flags, 'loop');
            if (loop !== undefined) op.loop = loop;
            const gain = strFlag(args.flags, 'gain');
            if (gain !== undefined) op.gainDb = parseDbFlag(gain, api);

            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            const newId = res.diff?.added?.[0] ?? Object.values(res.newIds ?? {})[0] ?? '';
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}added clip ${newId} at rev ${res.revision}`);
          },
        },

        set: {
          summary: 'Update clip properties',
          usage:
            'aus clip set <id> [--lane <laneId>] [--pat <patId> | --smp <smpId[:slcId]> [--slice <slcId>]] [--at <[@]bar:beat|beats>] [--len <dur|beats>] [--offset <dur|beats>] [--loop true|false] [--gain <dB>] [--dry-run]',
          examples: ['aus clip set clip2 --at 3:1 --len 8bar'],
          async run(args, api) {
            const slug = api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Clip id is required: aus clip set <id> ...', 2);
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sig = doc.tempo?.sig ?? [4, 4];

            const op = { op: 'clip.set', id };
            const laneId = strFlag(args.flags, 'lane');
            if (laneId !== undefined) op.laneId = laneId;

            const patId = strFlag(args.flags, 'pat') ?? strFlag(args.flags, 'pattern');
            const smpRaw = strFlag(args.flags, 'smp') ?? strFlag(args.flags, 'sample');
            const sliceFlag = strFlag(args.flags, 'slice');
            if (patId) {
              op.source = { kind: 'pattern', patternId: patId };
            } else if (smpRaw) {
              const [sampleId, inlineSlice] = smpRaw.split(':');
              const sliceId = sliceFlag ?? inlineSlice;
              op.source = sliceId
                ? { kind: 'sample', sampleId, sliceId }
                : { kind: 'sample', sampleId };
            }

            const atRaw = strFlag(args.flags, 'at') ?? strFlag(args.flags, 'start');
            if (atRaw !== undefined) op.startBeat = parsePositionOrBeats(atRaw, sig, api);
            const lenRaw = strFlag(args.flags, 'len') ?? strFlag(args.flags, 'length');
            if (lenRaw !== undefined) op.lengthBeats = parseDurationOrBeats(lenRaw, sig, api);
            const offsetRaw = strFlag(args.flags, 'offset');
            if (offsetRaw !== undefined) op.offsetBeats = parseDurationOrBeats(offsetRaw, sig, api);
            const loop = boolFlag(args.flags, 'loop');
            if (loop !== undefined) op.loop = loop;
            const gain = strFlag(args.flags, 'gain');
            if (gain !== undefined) op.gainDb = parseDbFlag(gain, api);

            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}updated ${id} at rev ${res.revision}`);
          },
        },

        rm: {
          summary: 'Remove a clip',
          usage: 'aus clip rm <id> [--dry-run] | --lane <laneId> (--all | --range <a..b>) [--dry-run]',
          examples: ['aus clip rm clip2', 'aus clip rm --lane lane1 --all', 'aus clip rm --lane lane1 --range 1:1..5:1'],
          async run(args, api) {
            api.requireProject();
            const laneId = strFlag(args.flags, 'lane');
            let op;
            let label;
            if (laneId) {
              if (args._.length) api.fail('Use either a clip id or --lane, not both.', 2);
              const all = boolFlag(args.flags, 'all') === true;
              const rangeRaw = strFlag(args.flags, 'range');
              if (all === Boolean(rangeRaw)) api.fail('Use exactly one of --all or --range a..b with --lane.', 2);
              if (all) {
                op = { op: 'clip.rm', laneId, all: true };
                label = `all clips on ${laneId}`;
              } else {
                const parts = rangeRaw.split('..');
                if (parts.length !== 2) api.fail(`Invalid --range "${rangeRaw}"; expected a..b.`, 2);
                const doc = await api.get(`projects/${encodeURIComponent(api.requireProject())}`);
                const sig = doc.tempo?.sig ?? [4, 4];
                const startBeat = parsePositionOrBeats(parts[0], sig, api);
                const endBeat = parsePositionOrBeats(parts[1], sig, api);
                if (endBeat <= startBeat) api.fail('--range end must be after its start.', 2);
                op = { op: 'clip.rm', laneId, startBeat, endBeat };
                label = `clips on ${laneId} in ${rangeRaw}`;
              }
            } else {
              const id = args._[0];
              if (!id || args._.length !== 1) api.fail('Usage: aus clip rm <id> | --lane <laneId> (--all | --range a..b).', 2);
              op = { op: 'clip.rm', id };
              label = id;
            }
            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}removed ${label} at rev ${res.revision}`);
          },
        },
      },
    },

    section: {
      summary: 'Manage arrangement sections',
      verbs: {
        ls: {
          summary: 'List sections',
          usage: 'aus section ls [--json]',
          examples: ['aus section ls'],
          async run(_args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sig = doc.tempo?.sig ?? [4, 4];
            const human = () => {
              if (!doc.sections.length) return 'No sections.';
              return doc.sections
                .map(
                  (s) =>
                    `${s.id} "${s.name}" @${formatBarBeat(s.startBeat, sig)}..@${formatBarBeat(s.endBeat, sig)}`,
                )
                .join('\n');
            };
            api.print(doc.sections, human);
          },
        },

        add: {
          summary: 'Add a section',
          usage: 'aus section add <name> (--range 1:1..5:1 | --start <[@]bar:beat> --end <[@]bar:beat>) [--dry-run]',
          examples: ['aus section add "Chorus" --start 5:1 --end 13:1'],
          async run(args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sig = doc.tempo?.sig ?? [4, 4];

            const name = args._[0] ?? strFlag(args.flags, 'name');
            if (!name) api.fail('Section name is required.', 2);

            let startRaw = strFlag(args.flags, 'start');
            let endRaw = strFlag(args.flags, 'end');
            const rangeRaw = strFlag(args.flags, 'range');
            if (rangeRaw) {
              const parts = rangeRaw.split('..');
              if (parts.length !== 2) api.fail(`Invalid --range "${rangeRaw}"; expected @a:b..@c:d.`, 2);
              [startRaw, endRaw] = parts;
            }
            if (!startRaw || !endRaw) api.fail('--start and --end (or --range) are required.', 2);

            const res = await api.ops(
              [
                {
                  op: 'section.add',
                  name,
                  startBeat: parsePositionOrBeats(startRaw, sig, api),
                  endBeat: parsePositionOrBeats(endRaw, sig, api),
                },
              ],
              { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) },
            );
            const newId = res.diff?.added?.[0] ?? Object.values(res.newIds ?? {})[0] ?? '';
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}added section ${newId} at rev ${res.revision}`);
          },
        },

        set: {
          summary: 'Update a section',
          usage: 'aus section set <id> [--name <name>] [--start <pos>] [--end <pos>] [--range <pos>..<pos>] [--dry-run]',
          examples: ['aus section set sec1 --name "Cold Intro" --end @5:1'],
          async run(args, api) {
            const slug = api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Section id is required.', 2);
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sig = doc.tempo?.sig ?? [4, 4];

            const op = { op: 'section.set', id };
            const name = strFlag(args.flags, 'name');
            if (name !== undefined) op.name = name;

            let startRaw = strFlag(args.flags, 'start');
            let endRaw = strFlag(args.flags, 'end');
            const rangeRaw = strFlag(args.flags, 'range');
            if (rangeRaw) {
              const parts = rangeRaw.split('..');
              if (parts.length !== 2) api.fail(`Invalid --range "${rangeRaw}".`, 2);
              [startRaw, endRaw] = parts;
            }
            if (startRaw !== undefined) op.startBeat = parsePositionOrBeats(startRaw, sig, api);
            if (endRaw !== undefined) op.endBeat = parsePositionOrBeats(endRaw, sig, api);

            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}updated ${id} at rev ${res.revision}`);
          },
        },

        rm: {
          summary: 'Remove a section',
          usage: 'aus section rm <id> [--dry-run] | --all [--dry-run]',
          examples: ['aus section rm sec2', 'aus section rm --all'],
          async run(args, api) {
            api.requireProject();
            const id = args._[0];
            const all = boolFlag(args.flags, 'all') === true;
            if (all === Boolean(id) || args._.length > 1) api.fail('Usage: aus section rm <id> | --all.', 2);
            const op = all ? { op: 'section.rm', all: true } : { op: 'section.rm', id };
            const label = all ? 'all sections' : id;
            const res = await api.ops([op], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}removed ${label} at rev ${res.revision}`);
          },
        },
      },
    },

    auto: autoNoun,

    ask: {
      summary: 'Read and respond to owner questions',
      verbs: {
        ls: {
          summary: 'List owner questions',
          usage: 'aus ask ls [--status open|answered|resolved] [--json]',
          examples: ['aus ask ls --status open'],
          async run(args, api) {
            const slug = api.requireProject();
            const status = strFlag(args.flags, 'status');
            const res = await api.get(`projects/${encodeURIComponent(slug)}/asks${status ? `?status=${encodeURIComponent(status)}` : ''}`);
            api.print(res.asks, () => res.asks.length ? res.asks.map((ask) => `${ask.id} [${ask.status}] ${ask.question} (${ask.replies.length} replies)`).join('\n') : 'No asks.');
          },
        },
        show: {
          summary: 'Show a question and its replies',
          usage: 'aus ask show <id> [--json]',
          examples: ['aus ask show ask1'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Usage: aus ask show <id>.', 2);
            const slug = api.requireProject();
            const { asks } = await api.get(`projects/${encodeURIComponent(slug)}/asks`);
            const ask = asks.find((item) => item.id === id);
            if (!ask) api.fail(`Ask "${id}" not found.`, 1);
            api.print(ask, () => [`${ask.id} [${ask.status}] rev ${ask.revision}`, ask.question, ...ask.replies.map((reply) => `  reply (${reply.author?.label ?? reply.author?.kind}): ${reply.text}`)].join('\n'));
          },
        },
        reply: {
          summary: 'Reply to a question', usage: 'aus ask reply <id> --text <text>', examples: ['aus ask reply ask1 --text "Done"'],
          async run(args, api) {
            api.requireProject();
            const id = args._[0]; const text = strFlag(args.flags, 'text') ?? args._.slice(1).join(' ').trim();
            if (!id || !text) api.fail('Usage: aus ask reply <id> --text <text>.', 2);
            const res = await api.ops([{ op: 'ask.reply', id, text }], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `replied to ${id} at rev ${res.revision}`);
          },
        },
        resolve: {
          summary: 'Resolve a question', usage: 'aus ask resolve <id>', examples: ['aus ask resolve ask1'],
          async run(args, api) {
            api.requireProject(); const id = args._[0];
            if (!id) api.fail('Usage: aus ask resolve <id>.', 2);
            const res = await api.ops([{ op: 'ask.set_status', id, status: 'resolved' }], { dryRun: Boolean(boolFlag(args.flags, 'dry-run')) });
            api.print(res, () => `resolved ${id} at rev ${res.revision}`);
          },
        },
      },
    },
  },
};
