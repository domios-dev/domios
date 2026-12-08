import path from 'node:path';

function parseFiniteNumber(raw, label, api) {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    api.fail(`${label} must be a finite number.`, 2);
  }
  return n;
}

function parseNumericWithUnit(raw, unitSuffixRe, label, api) {
  const cleaned = String(raw).trim().replace(unitSuffixRe, '');
  const n = Number(cleaned);
  if (!Number.isFinite(n)) {
    api.fail(`${label} must be a finite number (got "${raw}").`, 2);
  }
  return n;
}

function parseExpectRev(flags, api) {
  if (flags['expect-rev'] !== undefined && flags['expect-rev'] !== true) {
    const rev = Number(flags['expect-rev']);
    if (!Number.isInteger(rev) || rev < 0) {
      api.fail('Flag --expect-rev must be a non-negative integer.', 2);
    }
    return rev;
  }
  return undefined;
}

function formatDerivedFrom(derivedFrom) {
  if (!derivedFrom) return null;
  const src = derivedFrom.source;
  let srcText = '';
  if (src && 'sampleId' in src) {
    srcText = src.sliceId ? `${src.sampleId}:${src.sliceId}` : src.sampleId;
  } else if (src && 'render' in src && src.render) {
    srcText = src.render.stem
      ? `render rev ${src.render.revision} stem=${src.render.stem}`
      : `render rev ${src.render.revision}`;
  }
  const opsText = Array.isArray(derivedFrom.ops)
    ? derivedFrom.ops
        .map((o) => {
          const extras = Object.entries(o)
            .filter(([k]) => k !== 'op')
            .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(' ');
          return extras ? `${o.op}(${extras})` : o.op;
        })
        .join(' -> ')
    : '';
  return opsText ? `${srcText} [${opsText}]` : srcText;
}

export default {
  nouns: {
    sample: {
      summary: 'Manage project audio samples (import, inspect, trim, loop, peaks, remove).',
      verbs: {
        ls: {
          summary: 'List all samples in the active project.',
          usage: 'aus sample ls [--project <slug>] [--json]',
          examples: ['aus sample ls', 'aus sample ls --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            api.print({ samples: doc.samples }, () => {
              if (doc.samples.length === 0) return 'No samples in project.';
              return doc.samples
                .map(
                  (s) =>
                    `${s.id}  "${s.name}"  ${s.durationSec.toFixed(3)}s  ${s.sampleRate}Hz  ${s.channels}ch  slices=${s.slices.length}`,
                )
                .join('\n');
            });
          },
        },

        add: {
          summary: 'Import an audio file from disk into the active project.',
          usage: 'aus sample add <path> [--name "<name>"] [--expect-rev <n>] [--project <slug>] [--json]',
          examples: [
            'aus sample add ./kick.wav',
            'aus sample add ./drums.wav --name "Main break" --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const fileArg = args._[0];
            if (!fileArg) {
              api.fail('Missing audio file path; usage: aus sample add <path>.', 2);
            }
            const absPath = path.resolve(api.cwd, fileArg);
            const body = {
              path: absPath,
              actor: api.actor,
            };
            if (typeof args.flags.name === 'string' && args.flags.name.trim()) {
              body.name = args.flags.name.trim();
            }
            if (args.flags['expect-rev'] !== undefined && args.flags['expect-rev'] !== true) {
              const rev = Number(args.flags['expect-rev']);
              if (!Number.isInteger(rev) || rev < 0) {
                api.fail('Flag --expect-rev must be a non-negative integer.', 2);
              }
              body.expectedRevision = rev;
            }

            const res = await api.post(`projects/${encodeURIComponent(slug)}/samples`, body);
            const s = res.sample;
            api.print(
              res,
              () =>
                `Imported ${s.id} "${s.name}" (${s.durationSec.toFixed(3)}s, ${s.sampleRate} Hz, ${s.channels}ch, sha256=${s.sha256.slice(0, 12)}) at rev ${res.revision}.`,
            );
          },
        },

        show: {
          summary: 'Show metadata and slices for a sample.',
          usage: 'aus sample show <id> [--project <slug>] [--json]',
          examples: ['aus sample show smp1', 'aus sample show smp1 --json'],
          async run(args, api) {
            const slug = api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Missing sample id; usage: aus sample show <id>.', 2);
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sample = doc.samples.find((s) => s.id === id);
            if (!sample) api.fail(`Sample "${id}" was not found in project "${slug}".`, 1);
            api.print(sample, () => {
              const lines = [
                `${sample.id} "${sample.name}"  file=${sample.file}  sha256=${sample.sha256}`,
                `duration=${sample.durationSec.toFixed(3)}s  sr=${sample.sampleRate}Hz  ch=${sample.channels}`,
              ];
              if (sample.trim) lines.push(`trim=${sample.trim.startSec.toFixed(3)}s..${sample.trim.endSec.toFixed(3)}s`);
              if (sample.loop) lines.push(`loop=${sample.loop.startSec.toFixed(3)}s..${sample.loop.endSec.toFixed(3)}s`);
              if (Array.isArray(sample.tags) && sample.tags.length > 0) {
                lines.push(`tags=${sample.tags.join(',')}`);
              }
              const derived = formatDerivedFrom(sample.derivedFrom);
              if (derived) lines.push(`derivedFrom=${derived}`);
              if (sample.slices.length > 0) {
                lines.push(`slices (${sample.slices.length}):`);
                for (const sl of sample.slices) {
                  lines.push(`  ${sl.id}  ${sl.startSec.toFixed(3)}s..${sl.endSec.toFixed(3)}s${sl.name ? `  "${sl.name}"` : ''}`);
                }
              }
              return lines.join('\n');
            });
          },
        },

        rm: {
          summary: 'Remove a sample from the active project.',
          usage: 'aus sample rm <id> [--expect-rev <n>] [--dry-run] [--project <slug>] [--json]',
          examples: ['aus sample rm smp1'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Missing sample id; usage: aus sample rm <id>.', 2);
            const res = await api.ops([{ op: 'sample.rm', id }]);
            api.print(res, () => `Removed sample ${id} at rev ${res.revision}.`);
          },
        },

        trim: {
          summary: 'Set or clear a sample trim region in seconds.',
          usage: 'aus sample trim <id> <startSec> <endSec> | --clear [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus sample trim smp1 0.1 1.5', 'aus sample trim smp1 --clear'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Missing sample id; usage: aus sample trim <id> <startSec> <endSec>.', 2);
            let trim;
            if (args.flags.clear) {
              trim = null;
            } else {
              if (args._.length < 3) {
                api.fail('Provide <startSec> and <endSec>, or pass --clear.', 2);
              }
              trim = {
                startSec: parseFiniteNumber(args._[1], 'startSec', api),
                endSec: parseFiniteNumber(args._[2], 'endSec', api),
              };
            }
            const res = await api.ops([{ op: 'sample.set', id, trim }]);
            api.print(res, () =>
              trim
                ? `Set trim on ${id} to ${trim.startSec}s..${trim.endSec}s at rev ${res.revision}.`
                : `Cleared trim on ${id} at rev ${res.revision}.`,
            );
          },
        },

        loop: {
          summary: 'Set or clear a sample loop region in seconds.',
          usage: 'aus sample loop <id> <startSec> <endSec> | --clear [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus sample loop smp1 0.0 2.0', 'aus sample loop smp1 --clear'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Missing sample id; usage: aus sample loop <id> <startSec> <endSec>.', 2);
            let loop;
            if (args.flags.clear) {
              loop = null;
            } else {
              if (args._.length < 3) {
                api.fail('Provide <startSec> and <endSec>, or pass --clear.', 2);
              }
              loop = {
                startSec: parseFiniteNumber(args._[1], 'startSec', api),
                endSec: parseFiniteNumber(args._[2], 'endSec', api),
              };
            }
            const res = await api.ops([{ op: 'sample.set', id, loop }]);
            api.print(res, () =>
              loop
                ? `Set loop on ${id} to ${loop.startSec}s..${loop.endSec}s at rev ${res.revision}.`
                : `Cleared loop on ${id} at rev ${res.revision}.`,
            );
          },
        },

        peaks: {
          summary: 'Fetch waveform min/max peak buckets for a sample.',
          usage: 'aus sample peaks <id> [--px <n>] [--project <slug>] [--json]',
          examples: ['aus sample peaks smp1 --px 200 --json'],
          async run(args, api) {
            const slug = api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Missing sample id; usage: aus sample peaks <id>.', 2);
            const px = args.flags.px ? Number(args.flags.px) : 200;
            if (!Number.isInteger(px) || px < 16) api.fail('Flag --px must be an integer >= 16.', 2);
            const res = await api.get(
              `projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(id)}/peaks?px=${px}`,
            );
            api.print(
              res,
              () => `${res.sampleId}: ${res.peaks.length} peak buckets (${res.durationSec.toFixed(3)}s, ${res.sampleRate} Hz).`,
            );
          },
        },

        crop: {
          summary: 'Cut a time region from an existing sample into a new content-addressed sample.',
          usage: 'aus sample crop <smpId> --sec a..b [--name "<name>"] [--expect-rev <n>] [--dry-run] [--project <slug>] [--json]',
          examples: [
            'aus sample crop smp1 --sec 0.25..1.00',
            'aus sample crop smp1 --sec 0.1..0.6 --name "Snare hit" --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const id = args._[0];
            if (!id) api.fail('Missing sample id; usage: aus sample crop <smpId> --sec a..b.', 2);
            const sec = typeof args.flags.sec === 'string' ? args.flags.sec : undefined;
            if (!sec) api.fail('Missing required flag --sec a..b.', 2);
            const body = {
              sec,
              actor: api.actor,
              dryRun: Boolean(args.flags['dry-run']),
            };
            if (typeof args.flags.name === 'string' && args.flags.name.trim()) {
              body.name = args.flags.name.trim();
            }
            const expectRev = parseExpectRev(args.flags, api);
            if (expectRev !== undefined) body.expectedRevision = expectRev;

            const res = await api.post(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(id)}/crop`, body);
            const s = res.sample;
            api.print(res, () => {
              const prefix = res.dryRun ? 'Dry-run crop' : 'Cropped';
              return `${prefix} ${id} -> ${s.id} "${s.name}" (${s.durationSec.toFixed(3)}s, sha256=${s.sha256.slice(0, 12)}) at rev ${res.revision}.`;
            });
          },
        },

        'from-render': {
          summary: 'Bounce a bar or time region from a rendered mix or stem into a new sample.',
          usage: 'aus sample from-render [--rev <n>] [--stem <name>] (--bars a..b | --sec a..b) [--name "<name>"] [--expect-rev <n>] [--dry-run] [--project <slug>] [--json]',
          examples: [
            'aus sample from-render --bars 1..2',
            'aus sample from-render --rev 5 --stem drums --bars 1..3 --name "Drum bounce"',
            'aus sample from-render --sec 0.0..2.0 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const bars = typeof args.flags.bars === 'string' ? args.flags.bars : undefined;
            const sec = typeof args.flags.sec === 'string' ? args.flags.sec : undefined;
            if (!bars && !sec) {
              api.fail('Specify either --bars a..b or --sec a..b.', 2);
            }
            if (bars && sec) {
              api.fail('Specify only one of --bars or --sec, not both.', 2);
            }
            const body = {
              actor: api.actor,
              dryRun: Boolean(args.flags['dry-run']),
              ...(bars ? { bars } : { sec }),
            };
            if (typeof args.flags.rev === 'string') {
              const rev = Number(args.flags.rev);
              if (!Number.isInteger(rev) || rev < 0) api.fail('Flag --rev must be a non-negative integer.', 2);
              body.revision = rev;
            }
            if (typeof args.flags.stem === 'string' && args.flags.stem.trim()) {
              body.stem = args.flags.stem.trim();
            }
            if (typeof args.flags.name === 'string' && args.flags.name.trim()) {
              body.name = args.flags.name.trim();
            }
            const expectRev = parseExpectRev(args.flags, api);
            if (expectRev !== undefined) body.expectedRevision = expectRev;

            const res = await api.post(`projects/${encodeURIComponent(slug)}/samples/from-render`, body);
            const s = res.sample;
            const src = s.derivedFrom?.source?.render;
            const srcDesc = src ? `rev ${src.revision}${src.stem ? ` stem=${src.stem}` : ' mix'}` : 'render';
            api.print(res, () => {
              const prefix = res.dryRun ? 'Dry-run bounce' : 'Bounced';
              return `${prefix} ${srcDesc} -> ${s.id} "${s.name}" (${s.durationSec.toFixed(3)}s, ${s.sampleRate}Hz, ${s.channels}ch, sha256=${s.sha256.slice(0, 12)}) at rev ${res.revision}.`;
            });
          },
        },

        process: {
          summary: 'Process a sample deterministically (crop -> trim-silence -> reverse -> pitch -> stretch -> gain/normalize -> fades -> mono) into a new sample.',
          usage: 'aus sample process <smpId> [--crop a..b] [--trim-silence <dBFS>] [--reverse] [--pitch <st>] [--stretch <ratio>] [--gain <dB>] [--normalize <dBFS>] [--fade-in <ms>] [--fade-out <ms>] [--mono] [--name "<name>"] [--expect-rev <n>] [--dry-run] [--json]',
          examples: [
            'aus sample process smp1 --reverse --pitch +5',
            'aus sample process smp1 --stretch 1.5 --normalize -1 --fade-out 20',
            'aus sample process smp1 --trim-silence -50 --mono --name "Clean mono"',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            let id = args._[0];
            let reverse = args.flags.reverse !== undefined && args.flags.reverse !== false;
            let mono = args.flags.mono !== undefined && args.flags.mono !== false;

            // Recover positional id if user placed bare boolean flag (--reverse / --mono) before <smpId>
            if (!id && typeof args.flags.reverse === 'string') {
              id = args.flags.reverse;
              reverse = true;
            } else if (!id && typeof args.flags.mono === 'string') {
              id = args.flags.mono;
              mono = true;
            }

            if (!id) {
              api.fail('Missing sample id; usage: aus sample process <smpId> [options].', 2);
            }

            const body = {
              actor: api.actor,
              dryRun: Boolean(args.flags['dry-run']),
            };

            if (typeof args.flags.crop === 'string') body.crop = args.flags.crop;
            if (typeof args.flags['trim-silence'] === 'string') {
              body.trimSilenceDb = parseNumericWithUnit(args.flags['trim-silence'], /dbfs$|db$/i, '--trim-silence', api);
            }
            if (reverse) body.reverse = true;
            if (typeof args.flags.pitch === 'string') {
              body.pitchSemitones = parseNumericWithUnit(args.flags.pitch, /st$/i, '--pitch', api);
            }
            if (typeof args.flags.stretch === 'string') {
              body.stretchRatio = parseNumericWithUnit(args.flags.stretch, /x$/i, '--stretch', api);
            }
            if (typeof args.flags.gain === 'string') {
              body.gainDb = parseNumericWithUnit(args.flags.gain, /db$/i, '--gain', api);
            }
            if (typeof args.flags.normalize === 'string') {
              body.normalizeDbfs = parseNumericWithUnit(args.flags.normalize, /dbfs$|db$/i, '--normalize', api);
            }
            if (typeof args.flags['fade-in'] === 'string') {
              body.fadeInMs = parseNumericWithUnit(args.flags['fade-in'], /ms$/i, '--fade-in', api);
            }
            if (typeof args.flags['fade-out'] === 'string') {
              body.fadeOutMs = parseNumericWithUnit(args.flags['fade-out'], /ms$/i, '--fade-out', api);
            }
            if (mono) body.mono = true;

            if (typeof args.flags.name === 'string' && args.flags.name.trim()) {
              body.name = args.flags.name.trim();
            }
            const expectRev = parseExpectRev(args.flags, api);
            if (expectRev !== undefined) body.expectedRevision = expectRev;

            const res = await api.post(`projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(id)}/process`, body);
            const s = res.sample;
            const opsList = (s.derivedFrom?.ops ?? []).map((o) => o.op).join(' -> ');
            api.print(res, () => {
              const prefix = res.dryRun ? 'Dry-run processed' : 'Processed';
              return `${prefix} ${id} -> ${s.id} "${s.name}" [${opsList}] (${s.durationSec.toFixed(3)}s, ${s.sampleRate}Hz, ${s.channels}ch, sha256=${s.sha256.slice(0, 12)}) at rev ${res.revision}.`;
            });
          },
        },
      },
    },

    slice: {
      summary: 'Manage sample slices and transient auto-slicing.',
      verbs: {
        ls: {
          summary: 'List slices for one sample or all samples in the active project.',
          usage: 'aus slice ls [sampleId] [--project <slug>] [--json]',
          examples: ['aus slice ls', 'aus slice ls smp1 --json'],
          async run(args, api) {
            const slug = api.requireProject();
            const sampleId = args._[0];
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const samples = sampleId ? doc.samples.filter((s) => s.id === sampleId) : doc.samples;
            if (sampleId && samples.length === 0) {
              api.fail(`Sample "${sampleId}" was not found in project "${slug}".`, 1);
            }
            const rows = [];
            for (const s of samples) {
              for (const sl of s.slices) {
                rows.push({ sampleId: s.id, ...sl });
              }
            }
            api.print({ slices: rows }, () => {
              if (rows.length === 0) return 'No slices found.';
              return rows
                .map(
                  (r) =>
                    `${r.id}  (${r.sampleId})  ${r.startSec.toFixed(3)}s..${r.endSec.toFixed(3)}s${r.name ? `  "${r.name}"` : ''}`,
                )
                .join('\n');
            });
          },
        },

        auto: {
          summary: 'Auto-slice a sample at detected audio transients.',
          usage: 'aus slice auto <sampleId> [--sensitivity <0..1>] [--min-gap <sec>] [--no-replace] [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus slice auto smp1', 'aus slice auto smp1 --sensitivity 0.6 --min-gap 0.08 --json'],
          async run(args, api) {
            const sampleId = args._[0];
            if (!sampleId) api.fail('Missing sample id; usage: aus slice auto <sampleId>.', 2);
            const op = { op: 'slice.auto', sampleId };
            if (typeof args.flags.sensitivity === 'string') {
              op.sensitivity = parseFiniteNumber(args.flags.sensitivity, 'sensitivity', api);
            }
            if (typeof args.flags['min-gap'] === 'string') {
              op.minGapSec = parseFiniteNumber(args.flags['min-gap'], 'min-gap', api);
            }
            if (args.flags['no-replace']) {
              op.replace = false;
            }
            const res = await api.ops([op]);
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sample = doc.samples.find((s) => s.id === sampleId);
            const payload = { ...res, slices: sample?.slices ?? [] };
            api.print(
              payload,
              () =>
                `Created ${res.diff.added.length} slice(s) on ${sampleId} at rev ${res.revision}.`,
            );
          },
        },

        add: {
          summary: 'Add a manual slice to a sample.',
          usage: 'aus slice add <sampleId> <startSec> <endSec> [--name "<name>"] [--gain <dB>] [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus slice add smp1 0.0 0.5 --name "Kick"'],
          async run(args, api) {
            if (args._.length < 3) {
              api.fail('Usage: aus slice add <sampleId> <startSec> <endSec>.', 2);
            }
            const sampleId = args._[0];
            const startSec = parseFiniteNumber(args._[1], 'startSec', api);
            const endSec = parseFiniteNumber(args._[2], 'endSec', api);
            const op = { op: 'slice.add', sampleId, startSec, endSec };
            if (typeof args.flags.name === 'string') op.name = args.flags.name;
            if (typeof args.flags.gain === 'string') op.gainDb = parseFiniteNumber(args.flags.gain, 'gain', api);
            const res = await api.ops([op]);
            api.print(res, () => `Added slice ${res.newIds['+0'] ?? ''} on ${sampleId} at rev ${res.revision}.`);
          },
        },

        set: {
          summary: 'Update a slice boundary, name, or gain.',
          usage: 'aus slice set <sliceId> [--start <sec>] [--end <sec>] [--name "<name>"] [--gain <dB>] [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus slice set slc1 --name "Snare" --end 0.95'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Missing slice id; usage: aus slice set <sliceId> [options].', 2);
            const op = { op: 'slice.set', id };
            if (typeof args.flags.start === 'string') op.startSec = parseFiniteNumber(args.flags.start, 'start', api);
            if (typeof args.flags.end === 'string') op.endSec = parseFiniteNumber(args.flags.end, 'end', api);
            if (typeof args.flags.name === 'string') op.name = args.flags.name;
            if (typeof args.flags.gain === 'string') op.gainDb = parseFiniteNumber(args.flags.gain, 'gain', api);
            if (Object.keys(op).length === 2) {
              api.fail('Specify at least one of --start, --end, --name, or --gain.', 2);
            }
            const res = await api.ops([op]);
            api.print(res, () => `Updated slice ${id} at rev ${res.revision}.`);
          },
        },

        rm: {
          summary: 'Remove a slice by id (accepts <sliceId> or <sampleId> <sliceId>).',
          usage: 'aus slice rm [sampleId] <sliceId> [--expect-rev <n>] [--dry-run] [--json]',
          examples: ['aus slice rm slc1', 'aus slice rm smp1 slc1'],
          async run(args, api) {
            let sampleId;
            let id;
            if (args._.length >= 2) {
              sampleId = args._[0];
              id = args._[1];
            } else if (args._.length === 1) {
              const tok = args._[0];
              const colon = tok.indexOf(':');
              if (colon > 0 && colon < tok.length - 1) {
                sampleId = tok.slice(0, colon);
                id = tok.slice(colon + 1);
              } else {
                id = tok;
              }
            } else {
              api.fail('Missing slice id; usage: aus slice rm [sampleId] <sliceId>.', 2);
            }
            const op = sampleId ? { op: 'slice.rm', sampleId, id } : { op: 'slice.rm', id };
            const res = await api.ops([op]);
            api.print(res, () => `Removed slice ${id} at rev ${res.revision}.`);
          },
        },

        export: {
          summary: 'Export slices from a sample into standalone content-addressed samples.',
          usage: 'aus slice export <smpId> [--slices slcA,slcB] [--expect-rev <n>] [--dry-run] [--project <slug>] [--json]',
          examples: [
            'aus slice export smp1',
            'aus slice export smp1 --slices slc1,slc3 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const sampleId = args._[0];
            if (!sampleId) api.fail('Missing sample id; usage: aus slice export <smpId> [--slices slcA,slcB].', 2);
            const body = {
              actor: api.actor,
              dryRun: Boolean(args.flags['dry-run']),
            };
            if (typeof args.flags.slices === 'string' && args.flags.slices.trim()) {
              body.sliceIds = args.flags.slices
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            }
            const expectRev = parseExpectRev(args.flags, api);
            if (expectRev !== undefined) body.expectedRevision = expectRev;

            const res = await api.post(
              `projects/${encodeURIComponent(slug)}/samples/${encodeURIComponent(sampleId)}/slices/export`,
              body,
            );
            api.print(res, () => {
              const prefix = res.dryRun ? 'Dry-run exported' : 'Exported';
              const items = (res.samples ?? [])
                .map((s) => `  ${s.id} "${s.name}" (${s.durationSec.toFixed(3)}s, sha256=${s.sha256.slice(0, 12)})`)
                .join('\n');
              return `${prefix} ${res.samples.length} slice(s) from ${sampleId} at rev ${res.revision}:\n${items}`;
            });
          },
        },
      },
    },

    library: {
      summary: 'Populate built-in starter samples and drum kit generated from the synth core.',
      verbs: {
        defaults: {
          summary: 'Render deterministic default drum/synth one-shots and optional Basic kit sampler into the project.',
          usage: 'aus library defaults [--kit] [--oneshots] [--expect-rev <n>] [--dry-run] [--project <slug>] [--json]',
          examples: [
            'aus library defaults --kit',
            'aus library defaults --kit --oneshots',
            'aus library defaults --oneshots --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const kit = args.flags.kit !== undefined && args.flags.kit !== false;
            const oneshots = args.flags.oneshots !== undefined && args.flags.oneshots !== false;
            const body = {
              actor: api.actor,
              dryRun: Boolean(args.flags['dry-run']),
              ...(kit ? { kit: true } : {}),
              ...(oneshots ? { oneshots: true } : {}),
            };
            const expectRev = parseExpectRev(args.flags, api);
            if (expectRev !== undefined) body.expectedRevision = expectRev;

            const res = await api.post(`projects/${encodeURIComponent(slug)}/library/defaults`, body);
            api.print(res, () => {
              const prefix = res.dryRun ? 'Dry-run loaded' : 'Loaded';
              const lines = [
                `${prefix} ${res.samples.length} default sample(s)${res.kit ? ` + ${res.kit.id} "${res.kit.name}"` : ''} at rev ${res.revision}:`,
              ];
              for (const s of res.samples) {
                lines.push(`  ${s.id.padEnd(6)} "${s.name}"  ${s.durationSec.toFixed(3)}s  sha256=${s.sha256.slice(0, 12)}  tags=${(s.tags ?? []).join(',')}`);
              }
              if (res.kit) {
                const mapEntries = Object.entries(res.kit.params?.map ?? {})
                  .map(([k, v]) => `${k}=${v.slice}`)
                  .join(' ');
                lines.push(`  kit ${res.kit.id} "${res.kit.name}" (sampler): ${mapEntries}`);
              }
              return lines.join('\n');
            });
          },
        },
      },
    },
  },
};
