// Plain ESM CLI module for the render/export/AV-link domain.
// Implements: save, render (default, pin, unpin), info, export wav|flac|mp3.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

async function writeAtomicLocal(filePath, bytes) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, bytes);
  await fs.rename(tmp, filePath);
}

function flagString(flags, key) {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[v.length - 1]);
  return undefined;
}

function parseBits(raw) {
  if (raw === undefined) return 24;
  const s = String(raw).trim().toLowerCase();
  if (s === '16') return 16;
  if (s === '24') return 24;
  if (s === '32' || s === '32f') return 32;
  throw new Error(`Invalid bit depth "${raw}" (expected 16, 24, or 32f)`);
}

function parseRev(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid revision "${raw}" (expected non-negative integer)`);
  }
  return n;
}

function boolFlag(flags, key) {
  const v = flags?.[key];
  if (v === true || v === 'true' || v === '1') return true;
  if (v === false || v === 'false' || v === '0') return false;
  return undefined;
}

function fmtNum(n, maxDec = 2) {
  const c = Math.abs(n) < 1e-9 ? 0 : Math.round(n * 1e6) / 1e6;
  if (Math.abs(c - Math.round(c)) < 1e-9) return String(Math.round(c));
  return Number(c.toFixed(maxDec)).toString();
}

function fmtSigned(n, maxDec = 2) {
  const c = Math.abs(n) < 1e-9 ? 0 : Math.round(n * 1e6) / 1e6;
  return c > 0 ? `+${fmtNum(c, maxDec)}` : fmtNum(c, maxDec);
}

function fmtEq(eq) {
  return `${fmtSigned(eq.lowDb)}/${fmtSigned(eq.midDb)}/${fmtSigned(eq.highDb)}dB`;
}

function fmtComp(comp) {
  const att = comp.attackMs ?? 10;
  const rel = comp.releaseMs ?? 120;
  if (Math.abs(att - 10) <= 1e-9 && Math.abs(rel - 120) <= 1e-9) {
    return `${fmtNum(comp.thresholdDb)}:${fmtNum(comp.ratio)}`;
  }
  return `${fmtNum(comp.thresholdDb)}:${fmtNum(comp.ratio)}:${fmtNum(att)}:${fmtNum(rel)}`;
}

function parseMasterGain(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const val = Number(s.replace(/dB$/i, ''));
  if (!Number.isFinite(val)) api.fail(`Invalid --gain "${raw}"; expected dB (-60..+12) or off.`, 2);
  return Math.abs(val) <= 1e-9 ? null : val;
}

function parseMasterEq(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const parts = s.replace(/dB$/i, '').split('/');
  if (parts.length !== 3) {
    api.fail(`Invalid --eq "${raw}"; expected <low>/<mid>/<high> (e.g. 0/-2/+1) or off.`, 2);
  }
  const vals = parts.map((p) => Number(p.replace(/dB$/i, '')));
  if (vals.some((v) => !Number.isFinite(v))) {
    api.fail(`Invalid --eq "${raw}"; expected numeric dB values.`, 2);
  }
  if (vals.every((v) => Math.abs(v) <= 1e-9)) return null;
  return { lowDb: vals[0], midDb: vals[1], highDb: vals[2] };
}

function parseMasterGlue(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const parts = s.split(':');
  if (parts.length !== 2) {
    api.fail(`Invalid --glue "${raw}"; expected <thrDb>:<ratio> or off.`, 2);
  }
  const thresholdDb = Number(parts[0].replace(/dB$/i, ''));
  const ratio = Number(parts[1]);
  if (!Number.isFinite(thresholdDb) || !Number.isFinite(ratio)) {
    api.fail(`Invalid --glue "${raw}".`, 2);
  }
  return { thresholdDb, ratio };
}

function parseMasterLimit(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const ceilingDb = Number(s.replace(/dBFS$/i, '').replace(/dB$/i, ''));
  if (!Number.isFinite(ceilingDb)) {
    api.fail(`Invalid --limit "${raw}"; expected ceiling dBFS (-6..0) or off.`, 2);
  }
  return { ceilingDb };
}

function parseMasterTarget(raw, api) {
  const s = String(raw).trim();
  if (s.toLowerCase() === 'off') return null;
  const lufs = Number(s.replace(/LUFS$/i, ''));
  if (!Number.isFinite(lufs)) {
    api.fail(`Invalid --target "${raw}"; expected LUFS (-30..-6) or off.`, 2);
  }
  return lufs;
}

const EXPORT_LABELS = { wav: 'WAV (16/24-bit or 32-bit float)', flac: 'lossless FLAC (16/24-bit, needs ffmpeg)', mp3: '320 kbps MP3 (needs ffmpeg)' };

/** One `aus export <format>` verb; the backend renders and encodes, the CLI writes next to --out. */
function exportVerb(format) {
  const bitsUsage = format === 'mp3' ? '' : format === 'flac' ? ' [--bits 16|24]' : ' [--bits 16|24|32f]';
  return {
    summary: `Export the mix as ${EXPORT_LABELS[format]}, optionally with DAW stems (--stems) and a MIDI file (--midi)`,
    usage: `aus export ${format} --out <path>${bitsUsage} [--bars 1..9] [--stems] [--midi] [--project <slug>] [--json]`,
    examples: [
      `aus export ${format} --out ./mix.${format}`,
      `aus export ${format} --out ./exports/song.${format} --stems --midi`,
    ],
    async run(args, api) {
      const slug = api.requireProject();
      const out = flagString(args.flags, 'out');
      if (!out) api.fail('Missing required flag --out <path>.', 2);

      const bars = flagString(args.flags, 'bars');
      const stems = Boolean(args.flags['stems']);
      const midi = Boolean(args.flags['midi']);
      let bits;
      try {
        bits = parseBits(flagString(args.flags, 'bits'));
      } catch (err) {
        api.fail(err.message, 2);
      }
      if (format === 'flac' && bits === 32) api.fail('FLAC export supports --bits 16 or 24.', 2);

      const resolvedOut = path.resolve(api.cwd || process.cwd(), out);
      const res = await api.post(`projects/${encodeURIComponent(slug)}/export`, {
        inline: true,
        format,
        stems,
        midi,
        ...(format === 'mp3' ? {} : { bits }),
        ...(bars !== undefined ? { bars } : {}),
      });

      const files = [resolvedOut];
      await writeAtomicLocal(resolvedOut, Buffer.from(res.mixBase64, 'base64'));

      const writtenStems = [];
      if (stems && Array.isArray(res.stems) && res.stems.length > 0) {
        const stemsDir = path.join(path.dirname(resolvedOut), 'stems');
        for (const s of res.stems) {
          const stemAbs = path.join(stemsDir, path.basename(String(s.fileName)));
          await writeAtomicLocal(stemAbs, Buffer.from(s.wavBase64, 'base64'));
          writtenStems.push({ name: s.name, lane: s.lane, path: stemAbs });
          files.push(stemAbs);
        }
        if (typeof res.readme === 'string') {
          const readmePath = path.join(stemsDir, 'README.txt');
          await writeAtomicLocal(readmePath, res.readme);
          files.push(readmePath);
        }
      }
      let midiPath;
      if (typeof res.midiBase64 === 'string') {
        const parsed = path.parse(resolvedOut);
        midiPath = path.join(parsed.dir, `${parsed.name}.mid`);
        await writeAtomicLocal(midiPath, Buffer.from(res.midiBase64, 'base64'));
        files.push(midiPath);
      }

      const payload = {
        project: res.project,
        revision: res.revision,
        format: res.format ?? format,
        out: resolvedOut,
        durationSec: res.durationSec,
        sampleRate: res.sampleRate,
        bitDepth: res.bitDepth,
        loudnessLufs: res.loudnessLufs,
        peakDbfs: res.peakDbfs,
        ...(res.prePeakDbfs !== undefined ? { prePeakDbfs: res.prePeakDbfs } : {}),
        ...(res.stemsPoint !== undefined ? { stemsPoint: res.stemsPoint } : {}),
        sha256: res.sha256,
        stems: writtenStems,
        ...(midiPath ? { midi: midiPath } : {}),
        files,
      };

      api.print(payload, () => {
        const quality = format === 'mp3' ? '320 kbps' : `${payload.bitDepth}-bit`;
        const lines = [
          `exported ${payload.out} (${payload.format}, ${payload.durationSec.toFixed(3)}s, ${quality}, ${payload.loudnessLufs} LUFS, ${payload.peakDbfs} dBFS)`,
        ];
        for (const s of payload.stems) lines.push(`  stem ${s.name}: ${s.path}`);
        if (payload.midi) lines.push(`  midi: ${payload.midi}`);
        return lines.join('\n');
      });
    },
  };
}

export default {
  nouns: {
    master: {
      summary: 'Analyze mastering measurements per section',
      verbs: {
        analyze: {
          summary: 'Measure the latest rendered master',
          usage: 'aus master analyze [--bars <range>] [--project <slug>] [--json]',
          examples: ['aus master analyze'],
          async run(args, api) {
            const slug = api.requireProject();
            const result = await api.post(`projects/${encodeURIComponent(slug)}/master/analyze`, args.flags.bars ? {bars:String(args.flags.bars)} : {});
            const fmt = (n, digits = 1) => n === null || n === undefined ? 'n/a' : Number(n).toFixed(digits);
            api.print(result, () => result.sections.map((s) => `${s.name} (${s.id}): LUFS=${fmt(s.lufs)} short-max=${fmt(s.shortTermMaxLufs)} PLR=${fmt(s.plrDb)}dB crest=${fmt(s.crestDb)}dB low-corr=${fmt(s.lowCorrelation, 3)} pump=${fmt(s.pumpDepth, 3)} GR-avg=${fmt(s.limiterAvgDb)}dB GR-max=${fmt(s.limiterMaxDb)}dB`).join('\n'));
          },
        },
      },
    },
    save: {
      summary: 'Save the current revision snapshot and enqueue a contract render',
      verbs: {
        default: {
          summary: 'Save current revision and enqueue render',
          usage: 'aus save [--project <slug>] [--json]',
          examples: ['aus save', 'aus save --project demo --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const res = await api.post(`projects/${encodeURIComponent(slug)}/save`, { by: 'cli' });
            api.print(res, () => `saved ${slug} rev ${res.revision} (render queued)`);
          },
        },
      },
    },

    render: {
      summary: 'Render the project to the shared AV link contract and manage pinned revisions',
      verbs: {
        default: {
          summary: 'Save if needed, render, wait for completion, and print paths',
          usage: 'aus render [--project <slug>] [--json]',
          examples: ['aus render', 'aus render --project demo --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const res = await api.post(`projects/${encodeURIComponent(slug)}/render`, {
              wait: true,
              by: 'cli',
            });
            api.print(res, () => {
              const prePeakPart =
                res.prePeakDbfs !== undefined ? ` prePeak=${res.prePeakDbfs} dBFS` : '';
              const lines = [
                `rendered ${slug} rev ${res.revision}: ${res.path}`,
                `  duration=${res.durationSec.toFixed(3)}s loudness=${res.loudnessLufs} LUFS peak=${res.peakDbfs} dBFS${prePeakPart} sha256=${res.sha256}`,
              ];
              if (Array.isArray(res.stems) && res.stems.length > 0) {
                lines.push('  stems:');
                for (const s of res.stems) {
                  lines.push(`    ${s.name} (${s.lane}): ${s.path}`);
                }
              }
              return lines.join('\n');
            });
          },
        },

        pin: {
          summary: 'Pin a rendered revision so retention never prunes it',
          usage: 'aus render pin <rev> --by <label> [--note <text>] [--project <slug>] [--json]',
          examples: ['aus render pin 12 --by video-studio --note "Cut v3"'],
          async run(args, api) {
            const slug = api.requireProject();
            const revRaw = args._[0];
            if (revRaw === undefined) {
              api.fail('Usage: aus render pin <rev> --by <label> [--note <text>]', 2);
            }
            const by = flagString(args.flags, 'by');
            if (!by) {
              api.fail('Missing required flag --by <label>.', 2);
            }
            let revision;
            try {
              revision = parseRev(revRaw);
            } catch (err) {
              api.fail(err.message, 2);
            }
            const note = flagString(args.flags, 'note');
            const body = { action: 'pin', revision, by, ...(note !== undefined ? { note } : {}) };
            const res = await api.post(`projects/${encodeURIComponent(slug)}/renders/pins`, body);
            api.print(res, () => `pinned ${slug} rev ${revision} by ${by}`);
          },
        },

        unpin: {
          summary: 'Remove a pin from a rendered revision',
          usage: 'aus render unpin <rev> [--by <label>] [--project <slug>] [--json]',
          examples: ['aus render unpin 12', 'aus render unpin 12 --by video-studio'],
          async run(args, api) {
            const slug = api.requireProject();
            const revRaw = args._[0];
            if (revRaw === undefined) {
              api.fail('Usage: aus render unpin <rev> [--by <label>]', 2);
            }
            let revision;
            try {
              revision = parseRev(revRaw);
            } catch (err) {
              api.fail(err.message, 2);
            }
            const by = flagString(args.flags, 'by');
            const body = { action: 'unpin', revision, ...(by !== undefined ? { by } : {}) };
            const res = await api.post(`projects/${encodeURIComponent(slug)}/renders/pins`, body);
            api.print(res, () => `unpinned ${slug} rev ${revision}`);
          },
        },
      },
    },

    info: {
      summary: 'Show project revision, latest render, stems, and Video Studio link info',
      verbs: {
        default: {
          summary: 'Print project render and link contract info',
          usage: 'aus info [--project <slug>] [--json]',
          examples: ['aus info', 'aus info --project demo --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const info = await api.get(`projects/${encodeURIComponent(slug)}/info`);
            api.print(info, () => {
              const lines = [
                `${info.project} "${info.name}"`,
                `  revision: ${info.revision} (last saved: ${info.lastSavedRevision ?? 'none'}, render: ${info.renderStatus})`,
              ];
              if (info.latestRender) {
                const r = info.latestRender;
                const prePeakPart =
                  r.prePeakDbfs !== undefined ? `, prePeak ${r.prePeakDbfs} dBFS` : '';
                lines.push(
                  `  latest: rev ${r.revision} ${r.path} (${r.durationSec.toFixed(3)}s, ${r.loudnessLufs} LUFS, peak ${r.peakDbfs} dBFS${prePeakPart})`,
                );
              } else {
                lines.push('  latest: none');
              }
              if (Array.isArray(info.stems) && info.stems.length > 0) {
                lines.push(
                  `  stems: ${info.stems.map((s) => `${s.name}(${s.lane})${s.path ? '=' + s.path : ''}`).join(', ')}`,
                );
              }
              if (info.link) {
                lines.push(`  link.renderRoot: ${info.link.renderRoot}`);
                lines.push(`  link.latest: ${info.link.latest}`);
              }
              return lines.join('\n');
            });
          },
        },
      },
    },

    export: {
      summary: 'Export the mix (WAV, FLAC or MP3), DAW-ready stems and a MIDI file to local paths resolved against the caller CWD',
      verbs: { wav: exportVerb('wav'), flac: exportVerb('flac'), mp3: exportVerb('mp3') },
    },

    mix: {
      summary: 'Configure the master bus and inspect per-lane channel strips and loudness',
      verbs: {
        bus: {
          summary: 'Configure the global reverb or delay return bus',
          usage: 'aus mix bus <reverb|delay> [--type room|plate|hall] [--decay <s>] [--predelay <ms>] [--damp <0..1>] [--hpf <Hz>] [--mix-gain <dB>] [--size <0.25..2>] [--time <division>] [--feedback <0..0.95>] [--tone <Hz>] [--pingpong true|false] [--dry-run] [--json]',
          examples: ['aus mix bus reverb --type plate --decay 1.8 --predelay 24 --damp 0.4 --hpf 180 --mix-gain -8', 'aus mix bus delay --time 1/8d --feedback 0.35 --tone 7000 --pingpong true'],
          async run(args, api) {
            api.requireProject();
            const kind=args._[0]; if(kind!=='reverb'&&kind!=='delay') api.fail('Bus must be reverb or delay.',2);
            const op={op:'bus.set'};
            if(kind==='reverb') {
              const type=flagString(args.flags,'type')??'room'; if(!['room','plate','hall'].includes(type)) api.fail('--type must be room, plate, or hall.',2);
              const num=(key,def)=>{const raw=flagString(args.flags,key);const v=raw===undefined?def:Number(raw.replace(/(ms|hz|db)$/i,''));if(!Number.isFinite(v))api.fail(`Invalid --${key}.`,2);return v;};
              op.reverb={type,decay:num('decay',1.8),predelayMs:num('predelay',20),damp:num('damp',.4),hpfHz:num('hpf',120),mixGainDb:num('mix-gain',-6),size:num('size',1)};
            } else {
              const time=flagString(args.flags,'time')??'1/4'; const feedback=Number(flagString(args.flags,'feedback')??.35); const toneHz=Number(String(flagString(args.flags,'tone')??8000).replace(/hz$/i,'')); const pingpong=boolFlag(args.flags,'pingpong')??false;
              op.delay={division:time,feedback,toneHz,pingpong};
            }
            const res=await api.ops([op],{dryRun:Boolean(boolFlag(args.flags,'dry-run'))});
            api.print(res,()=>`${res.dryRun?'dry-run: ':''}updated ${kind} bus at rev ${res.revision}`);
          },
        },
        master: {
          summary: 'Set or clear master bus gain, EQ, glue compressor, brickwall limiter, and loudness target',
          usage:
            'aus mix master [--gain <dB|off>] [--eq <l/m/h|off>] [--glue <thr:ratio|off>] [--mb <low/high|off>] [--mb-low <thr:ratio:att:rel>] [--mb-mid <thr:ratio:att:rel>] [--mb-high <thr:ratio:att:rel>] [--clip <ceiling:knee|off>] [--pump <source:depth:attack:release|off>] [--punch <attack:sustain|off>] [--parallel <thr:ratio:mix|off>] [--limit <dB|off>] [--target <LUFS|off>] [--width <0..2>] [--tape <0..1>] [--noise <dB>] [--dry-run] [--json]',
          examples: [
            'aus mix master --limit -1 --target -14',
            'aus mix master --glue -18:2 --eq 0/-1/+1 --limit -1 --target -14',
            'aus mix master --target off --limit off',
          ],
          async run(args, api) {
            const project = api.requireProject();
            const op = { op: 'master.set' };
            let touched = false;

            for (const [flag, ranges, names] of [
              ['pump', [[0, 1], [0, 1000], [1, 5000]], ['depth', 'attackMs', 'releaseMs']],
              ['punch', [[-1, 1], [-1, 1]], ['attack', 'sustain']],
              ['parallel', [[-60, 0], [1, 20], [0, 1]], ['thresholdDb', 'ratio', 'mix']],
              ['clip', [[-24, 0], [0, 1]], ['ceilingDb', 'knee']],
            ]) {
              const raw = flagString(args.flags, flag);
              if (raw === undefined) continue;
              touched = true;
              if (raw === 'off') { op[flag] = null; continue; }
              const parts = raw.split(':');
              const source = flag === 'pump' ? parts.shift() : undefined;
              if ((flag === 'pump' && !source) || parts.length !== ranges.length || parts.some((v, i) => v.trim() === '' || !Number.isFinite(Number(v)) || Number(v) < ranges[i][0] || Number(v) > ranges[i][1])) api.fail(`Invalid --${flag} "${raw}".`, 2);
              op[flag] = Object.fromEntries(names.map((name, i) => [name, Number(parts[i])]));
              if (source !== undefined) op[flag].source = source;
            }

            const mbRaw = flagString(args.flags, 'mb');
            const bandRaws = ['low', 'mid', 'high'].map((name) => flagString(args.flags, `mb-${name}`));
            if (mbRaw !== undefined || bandRaws.some((v) => v !== undefined)) {
              touched = true;
              if (mbRaw === 'off') {
                if (bandRaws.some((v) => v !== undefined)) api.fail('Cannot combine --mb off with band settings.', 2);
                op.mb = null;
              } else {
                const doc = await api.get(`projects/${encodeURIComponent(project)}`);
                const bandDefault = { thresholdDb: -18, ratio: 1, attackMs: 10, releaseMs: 120 };
                const old = doc.master?.mb;
                const cross = mbRaw === undefined ? (old ? [old.lowHz, old.highHz] : undefined) : mbRaw.split('/').map(Number);
                if (!cross || cross.length !== 2 || cross.some((x) => !Number.isFinite(x)) || cross[0] < 20 || cross[0] > 5000 || cross[1] < 40 || cross[1] > 20000 || cross[0] >= cross[1]) api.fail('--mb requires low/high crossover frequencies.', 2);
                op.mb = { lowHz: cross[0], highHz: cross[1], low: old?.low ?? bandDefault, mid: old?.mid ?? bandDefault, high: old?.high ?? bandDefault };
                for (const [i, name] of ['low', 'mid', 'high'].entries()) {
                  const raw = bandRaws[i]; if (raw === undefined) continue;
                  const parts = raw.split(':'), vals = parts.map(Number);
                  if (parts.length !== 4 || parts.some((v) => !v) || vals.some((v) => !Number.isFinite(v)) || vals[0] < -60 || vals[0] > 0 || vals[1] < 1 || vals[1] > 20 || vals[2] < .1 || vals[2] > 200 || vals[3] < 1 || vals[3] > 5000) api.fail(`Invalid --mb-${name}.`, 2);
                  op.mb[name] = { thresholdDb: vals[0], ratio: vals[1], attackMs: vals[2], releaseMs: vals[3] };
                }
              }
            }

            const gainRaw = flagString(args.flags, 'gain');
            if (gainRaw !== undefined) {
              op.gainDb = parseMasterGain(gainRaw, api);
              touched = true;
            }
            const eqRaw = flagString(args.flags, 'eq');
            if (eqRaw !== undefined) {
              op.eq = parseMasterEq(eqRaw, api);
              touched = true;
            }
            const glueRaw = flagString(args.flags, 'glue');
            if (glueRaw !== undefined) {
              op.glue = parseMasterGlue(glueRaw, api);
              touched = true;
            }
            const limitRaw = flagString(args.flags, 'limit');
            if (limitRaw !== undefined) {
              op.limit = parseMasterLimit(limitRaw, api);
              touched = true;
            }
            const targetRaw = flagString(args.flags, 'target');
            if (targetRaw !== undefined) {
              op.targetLufs = parseMasterTarget(targetRaw, api);
              touched = true;
            }
            for (const [flag,key,min,max] of [['width','width',0,2],['tape','tape',0,1],['noise','noiseDb',-120,0]]) {
              const raw=flagString(args.flags,flag); if(raw===undefined) continue;
              const value=Number(raw.replace(/dB$/i,''));
              if(!Number.isFinite(value)||value<min||value>max) api.fail(`--${flag} must be between ${min} and ${max}.`,2);
              op[key]=value; touched=true;
            }

            if (!touched) {
              api.fail(
                'Specify at least one master option: --gain, --eq, --glue, --limit, or --target.',
                2,
              );
            }

            const dryRun = Boolean(boolFlag(args.flags, 'dry-run'));
            const res = await api.ops([op], { dryRun });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}updated master at rev ${res.revision}`);
          },
        },

        show: {
          summary: 'Show per-lane channel strips, master bus settings, and last render LUFS/peak/prePeak',
          usage: 'aus mix show [--project <slug>] [--json]',
          examples: ['aus mix show', 'aus mix show --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const [doc, info] = await Promise.all([
              api.get(`projects/${encodeURIComponent(slug)}`),
              api.get(`projects/${encodeURIComponent(slug)}/info`),
            ]);

            const payload = {
              project: doc.slug,
              revision: doc.revision,
              lanes: (doc.lanes ?? []).map((l) => ({
                id: l.id,
                name: l.name,
                kind: l.kind,
                stem: l.stem,
                gainDb: l.gainDb,
                pan: l.pan,
                mute: l.mute,
                solo: l.solo,
                eq: l.eq ?? null,
                hpfHz: l.hpfHz ?? null,
                comp: l.comp ?? null,
                sends: l.sends ?? null,
                duck: l.duck ?? null,
              })),
              master: doc.master ?? null,
              buses: doc.buses ?? null,
              render: info.latestRender
                ? {
                    revision: info.latestRender.revision,
                    status: info.renderStatus,
                    loudnessLufs: info.latestRender.loudnessLufs,
                    peakDbfs: info.latestRender.peakDbfs,
                    prePeakDbfs: info.latestRender.prePeakDbfs ?? null,
                    stemsPoint: info.latestRender.stemsPoint ?? 'post-lane-pre-master',
                  }
                : null,
            };

            api.print(payload, () => {
              const lines = [`mix ${payload.project} (rev ${payload.revision})`];
              lines.push('  lanes:');
              if (payload.lanes.length === 0) {
                lines.push('    (none)');
              } else {
                for (const l of payload.lanes) {
                  const strip = [
                    `gain=${fmtSigned(l.gainDb)}dB`,
                    `pan=${fmtNum(l.pan)}`,
                    `hpf=${l.hpfHz !== null ? `${fmtNum(l.hpfHz)}Hz` : 'off'}`,
                    `eq=${l.eq ? fmtEq(l.eq) : 'off'}`,
                    `comp=${l.comp ? fmtComp(l.comp) : 'off'}`,
                    `send=reverb:${fmtNum(l.sends?.reverb ?? 0)},delay:${fmtNum(l.sends?.delay ?? 0)}`,
                    `duck=${l.duck ? `${l.duck.sourceLaneId}:${fmtNum(l.duck.depth)}:${fmtNum(l.duck.releaseMs)}ms` : 'off'}`,
                  ];
                  if (l.mute) strip.push('mute');
                  if (l.solo) strip.push('solo');
                  lines.push(`    ${l.id} "${l.name}" [${l.stem}]: ${strip.join(' ')}`);
                }
              }

              const m = payload.master;
              if (payload.buses?.reverb) { const b=payload.buses.reverb; lines.push(`  reverb: type=${b.type} decay=${fmtNum(b.decay)}s predelay=${fmtNum(b.predelayMs)}ms damp=${fmtNum(b.damp)} hpf=${fmtNum(b.hpfHz)}Hz gain=${fmtSigned(b.mixGainDb)}dB size=${fmtNum(b.size)}`); }
              if (payload.buses?.delay) { const b=payload.buses.delay; lines.push(`  delay: time=${b.division} feedback=${fmtNum(b.feedback)} tone=${fmtNum(b.toneHz)}Hz pingpong=${b.pingpong}`); }
              if (!m) {
                lines.push('  master: off');
              } else {
                const mParts = [];
                if (m.gainDb !== undefined) mParts.push(`gain=${fmtSigned(m.gainDb)}dB`);
                if (m.eq) mParts.push(`eq=${fmtEq(m.eq)}`);
                if (m.glue) mParts.push(`glue=${fmtNum(m.glue.thresholdDb)}:${fmtNum(m.glue.ratio)}`);
                if (m.limit) mParts.push(`limit=${fmtNum(m.limit.ceilingDb)}dBFS`);
                if (m.targetLufs !== undefined) mParts.push(`target=${fmtNum(m.targetLufs)}LUFS`);
                if (m.width !== undefined) mParts.push(`width=${fmtNum(m.width)}`);
                if (m.tape !== undefined) mParts.push(`tape=${fmtNum(m.tape)}`);
                if (m.noiseDb !== undefined) mParts.push(`noise=${fmtNum(m.noiseDb)}dB`);
                lines.push(`  master: ${mParts.length > 0 ? mParts.join(' ') : 'off'}`);
              }

              if (payload.render) {
                const r = payload.render;
                const prePart = r.prePeakDbfs !== null ? ` prePeak=${r.prePeakDbfs} dBFS` : '';
                lines.push(
                  `  render (rev ${r.revision}, ${r.status}): loudness=${r.loudnessLufs} LUFS peak=${r.peakDbfs} dBFS${prePart} stems=${r.stemsPoint}`,
                );
              } else {
                lines.push('  render: none');
              }

              return lines.join('\n');
            });
          },
        },
      },
    },
  },
};
