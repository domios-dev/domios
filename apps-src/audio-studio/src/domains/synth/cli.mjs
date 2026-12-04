import { warnNondeterministic } from '../../shared/plugin-warning.mjs';
import fs from 'node:fs';
import path from 'node:path';

function readInputFileOrStdin(fileArg) {
  if (fileArg === '-') {
    return fs.readFileSync(0, 'utf8');
  }
  return fs.readFileSync(fileArg, 'utf8');
}

function formatRefusalLine(r) {
  const loc = `line ${r.line ?? 1}, col ${r.col ?? 1}`;
  const idPart = r.id ? ` (${r.id})` : '';
  return `${loc}${idPart}: ${r.rule} — ${r.message}`;
}

const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const NOTE_LETTER_TO_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function parsePitchMidi(input) {
  const s = String(input).trim();
  const m = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(s);
  if (!m) return null;
  let semi = NOTE_LETTER_TO_SEMI[m[1].toUpperCase()];
  if (m[2] === '#') semi += 1;
  else if (m[2] === 'b') semi -= 1;
  const midi = (Number(m[3]) + 1) * 12 + semi;
  return midi >= 0 && midi <= 127 ? midi : null;
}

function formatPitchMidi(midi) {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const semi = ((clamped % 12) + 12) % 12;
  const octave = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES_SHARP[semi]}${octave}`;
}

function parseCommaListFlag(raw) {
  if (!raw || raw === true) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of arr) {
    for (const part of String(item).split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function parseNumericParams(raw, api) {
  if (raw === undefined) return undefined;
  const result = {};
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    if (typeof entry !== 'string') api.fail('--param requires id=value.', 2);
    const equals = entry.indexOf('=');
    const id = entry.slice(0, equals).trim(), valueText = entry.slice(equals + 1).trim();
    const value = Number(valueText);
    if (equals < 1 || !id || !valueText || !Number.isFinite(value)) api.fail(`Invalid parameter "${entry}"; expected id=number.`, 2);
    if (Object.hasOwn(result, id)) api.fail(`Parameter "${id}" was supplied more than once.`, 2);
    Object.defineProperty(result, id, { value, enumerable: true, configurable: true, writable: true });
  }
  return result;
}

function parseOptionalExpectRev(flags, api) {
  const raw = flags['expect-rev'];
  if (raw === undefined || raw === false) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    api.fail('Flag --expect-rev must be a non-negative integer.', 2);
  }
  return n;
}

function parseOptionalIntFlag(raw, name, api, defaultVal, min, max) {
  if (raw === undefined || raw === false) return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    const range = min !== undefined && max !== undefined ? ` between ${min} and ${max}` : '';
    api.fail(`Flag --${name} must be an integer${range}.`, 2);
  }
  return n;
}

function parseOptionalFloatFlag(raw, name, api, defaultVal, min, max) {
  if (raw === undefined || raw === false) return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n) || (min !== undefined && n < min) || (max !== undefined && n > max)) {
    const range = min !== undefined && max !== undefined ? ` in ${min}..${max}` : '';
    api.fail(`Flag --${name} must be a number${range}.`, 2);
  }
  return n;
}

function formatVariantDeltas(deltas, maxShown = 12) {
  if (!Array.isArray(deltas) || deltas.length === 0) return ['    (no parameter changes)'];
  const lines = [];
  const shown = deltas.slice(0, maxShown);
  for (const d of shown) {
    lines.push(`    ${d.path}: ${d.before} -> ${d.after}`);
  }
  if (deltas.length > maxShown) {
    lines.push(`    … +${deltas.length - maxShown} more`);
  }
  return lines;
}

function formatVariantTreeLines(node, prefix = '', isLast = true, isRoot = true) {
  const meta = [];
  if (node.lineage) {
    const l = node.lineage;
    const parts = [l.op];
    if (l.generation !== undefined) parts.push(`gen=${l.generation}`);
    parts.push(`seed=${l.seed}`);
    if (l.amount !== undefined) parts.push(`amount=${Number(l.amount).toFixed(2)}`);
    meta.push(parts.join(' '));
  }
  if (node.fitError !== undefined) {
    meta.push(`dist=${Number(node.fitError).toFixed(3)}`);
  }
  if (node.likes > 0) {
    meta.push(`likes=${node.likes}`);
  }
  const metaStr = meta.length > 0 ? `  [${meta.join(' · ')}]` : '';
  const connector = isRoot ? '' : isLast ? '└─ ' : '├─ ';
  const lines = [`${prefix}${connector}${node.id} "${node.name}" (${node.engine})${metaStr}`];
  const childPrefix = isRoot ? '' : `${prefix}${isLast ? '   ' : '│  '}`;
  const children = Array.isArray(node.children) ? node.children : [];
  for (let i = 0; i < children.length; i++) {
    lines.push(...formatVariantTreeLines(children[i], childPrefix, i === children.length - 1, false));
  }
  return lines;
}

function collectDescendantIdsCli(instruments, rootId) {
  const childrenByParent = new Map();
  for (const inst of instruments) {
    for (const p of inst.lineage?.parents ?? []) {
      const list = childrenByParent.get(p) ?? [];
      list.push(inst.id);
      childrenByParent.set(p, list);
    }
  }
  const visited = new Set([rootId]);
  const out = [];
  const queue = [...(childrenByParent.get(rootId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    out.push(id);
    for (const child of childrenByParent.get(id) ?? []) {
      if (!visited.has(child)) queue.push(child);
    }
  }
  return out;
}

export default {
  nouns: {
    engine: {
      summary: 'Inspect and register synth engine definitions (engines as data)',
      verbs: {
        ls: {
          summary: 'List built-in and project-local synth engines',
          usage: 'aus engine ls [--project <slug>] [--json]',
          examples: ['aus engine ls', 'aus engine ls --json'],
          async run(_args, api) {
            const q = api.project ? `?project=${encodeURIComponent(api.project)}` : '';
            const res = await api.get(`engines${q}`);
            const engines = res.engines ?? [];
            api.print(engines, () => {
              if (engines.length === 0) return 'No engines registered.';
              return engines
                .map((e) => `${e.kind.padEnd(14)} ${e.title.padEnd(20)} ${e.builtIn ? 'built-in' : 'project '} (${e.params.length} params)`)
                .join('\n');
            });
          },
        },

        show: {
          summary: 'Show an engine definition and its parameters',
          usage: 'aus engine show <kind> [--project <slug>] [--json]',
          examples: ['aus engine show additive', 'aus engine show subtractive --json'],
          async run(args, api) {
            const kind = args._[0];
            if (!kind) api.fail('Usage: aus engine show <kind>', 2);
            const q = api.project ? `?project=${encodeURIComponent(api.project)}` : '';
            let engine;
            try {
              engine = await api.get(`engines/${encodeURIComponent(kind)}${q}`);
            } catch (err) {
              api.fail(err?.body?.message ?? err?.message ?? `Engine "${kind}" not found.`, 1);
            }
            api.print(engine, () => {
              const lines = [
                `${engine.kind} — ${engine.title} (${engine.builtIn ? 'built-in' : 'project-local'})`,
                `Parameters (${engine.params.length}):`,
              ];
              for (const p of engine.params) {
                const range = p.min !== undefined && p.max !== undefined ? ` [${p.min}..${p.max}${p.unit ? ` ${p.unit}` : ''}]` : '';
                const vals = p.values ? ` (${p.values.join('|')})` : '';
                const doc = p.doc ? ` — ${p.doc}` : '';
                lines.push(`  ${p.path}: ${p.type}${range}${vals}${doc}`);
              }
              return lines.join('\n');
            });
          },
        },

        add: {
          summary: 'Register a project-local synth engine from a JSON file',
          usage: 'aus engine add <file.json> [--dry-run] [--expect-rev N] [--json]',
          examples: ['aus engine add dual-bp.engine.json', 'aus engine add custom.engine.json --json'],
          async run(args, api) {
            const file = args._[0];
            if (!file) api.fail('Usage: aus engine add <file.json>', 2);
            let rawText;
            try {
              rawText = readInputFileOrStdin(file);
            } catch (err) {
              api.fail(`Cannot read "${file}": ${err.message}`, 2);
            }
            let engineJson;
            try {
              engineJson = JSON.parse(rawText);
            } catch (err) {
              api.fail(`Invalid JSON in "${file}": ${err.message}`, 1);
            }
            const dryRun = Boolean(args.flags['dry-run']);
            const res = await api.ops([{ op: 'engine.add', engine: engineJson }], { dryRun });
            api.print(res, () => {
              const verb = dryRun ? 'dry-run engine.add' : 'added engine';
              return `${verb} "${engineJson.kind ?? 'unknown'}" at rev ${res.revision}`;
            });
          },
        },
      },
    },

    instrument: {
      summary: 'Manage project instruments, patch text, and audition renders',
      verbs: {
        ls: {
          summary: 'List instruments in the active project',
          usage: 'aus instrument ls [--project <slug>] [--json]',
          examples: ['aus instrument ls', 'aus instrument ls --json'],
          async run(_args, api) {
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const instruments = doc.instruments ?? [];
            api.print(instruments, () => {
              if (instruments.length === 0) return 'No instruments in project.';
              return instruments
                .map((i) => `${i.id.padEnd(8)} "${i.name}" engine=${i.engine} v${i.version}`)
                .join('\n');
            });
          },
        },

        show: {
          summary: 'Show one instrument in detail',
          usage: 'aus instrument show <id> [--project <slug>] [--json]',
          examples: ['aus instrument show ins1', 'aus instrument show ins1 --json'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Usage: aus instrument show <id>', 2);
            const slug = api.requireProject();
            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const inst = (doc.instruments ?? []).find((i) => i.id === id);
            if (!inst) api.fail(`Instrument "${id}" not found in project "${slug}".`, 1);
            api.print(inst, () => {
              const lines = [`${inst.id} "${inst.name}" engine=${inst.engine} version=${inst.version}`];
              if (inst.source) {
                lines.push(`source: ${JSON.stringify(inst.source)}`);
              }
              if (inst.lineage) {
                lines.push(`lineage: ${JSON.stringify(inst.lineage)}`);
              }
              for (const [k, v] of Object.entries(inst.params ?? {})) {
                lines.push(`  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
              }
              return lines.join('\n');
            });
          },
        },

        new: {
          summary: 'Create a new instrument from a synth engine or a built-in preset',
          usage: 'aus instrument new (--engine <kind> --name "<name>" [--plugin <id>] | --preset <name> [--name "<name>"]) [--param <id=value>] [--dry-run] [--expect-rev N] [--json]',
          examples: [
            'aus instrument new --engine subtractive --name "Warm bass"',
            'aus instrument new --preset fm-bell',
            'aus instrument new --preset "Saw bass" --name "Lead bass" --json',
          ],
          async run(args, api) {
            const presetName = typeof args.flags.preset === 'string' ? args.flags.preset.trim() : '';
            let engine = typeof args.flags.engine === 'string' ? args.flags.engine.trim() : '';
            let name = typeof args.flags.name === 'string' ? args.flags.name.trim() : '';
            let params;

            if (presetName) {
              let preset;
              try {
                preset = await api.get(`presets/${encodeURIComponent(presetName)}`);
              } catch (err) {
                api.fail(err?.body?.message ?? err?.message ?? `Preset "${presetName}" not found.`, 1);
              }
              engine = preset.engine;
              if (!name) name = preset.name;
              params = preset.params;
            } else if (!engine || !name) {
              api.fail('Usage: aus instrument new --engine <kind> --name "<name>" | --preset <name> [--name "<name>"]', 2);
            }

            let plugin;
            if (engine === 'wam') {
              const ref = typeof args.flags.plugin === 'string' ? args.flags.plugin.trim() : '';
              if (!ref) api.fail('WAM instruments require --plugin <id>.', 2);
              const [id, version] = ref.split('@');
              const result = await api.get(`plugins/${encodeURIComponent(id)}`);
              const matches = result.plugins.filter((p) => p.descriptor.kind === 'instrument' && (!version || p.pin.version === version));
              if (matches.length !== 1) api.fail('Select one installed instrument plugin version using id@version.', 2);
              warnNondeterministic(api, matches[0].descriptor);
              plugin = matches[0].pin;
            }
            const overrides = parseNumericParams(args.flags.param, api);
            if (overrides) params = { ...params, ...overrides };
            const dryRun = Boolean(args.flags['dry-run']);
            const op = { op: 'instrument.add', engine, name, ...(params ? { params } : {}), ...(plugin ? { plugin } : {}) };
            const res = await api.ops([op], { dryRun });
            const newId = res.diff?.added?.[0] ?? Object.values(res.newIds ?? {})[0] ?? '?';
            const presetNote = presetName ? ` preset=${presetName}` : '';
            api.print({ ...res, id: newId, ...(presetName ? { preset: presetName } : {}) }, () =>
              dryRun
                ? `dry-run at rev ${res.revision}: instrument.add "${name}" engine=${engine}${presetNote} → ${newId}`
                : `created ${newId} "${name}" (engine=${engine}${presetNote}) at rev ${res.revision}`,
            );
          },
        },

        update: {
          summary: 'Update instrument parameter values.',
          usage: 'aus instrument update <id> --param <id=value> [--param <id=value>] [--dry-run] [--json]',
          examples: ['aus instrument update ins1 --param gain=0.5'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Usage: aus instrument update <id> --param <id=value>.', 2);
            const params = parseNumericParams(args.flags.param, api);
            if (!params || !Object.keys(params).length) api.fail('At least one --param is required.', 2);
            const res = await api.ops([{ op: 'instrument.set', id, params }], { dryRun: Boolean(args.flags['dry-run']) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}updated ${id} at rev ${res.revision}`);
          },
        },

        rm: {
          summary: 'Remove an unused instrument or clean up variants of an instrument',
          usage: 'aus instrument rm (<id> | --variants-of <insId> [--except id,...]) [--dry-run] [--expect-rev N] [--json]',
          examples: [
            'aus instrument rm ins2',
            'aus instrument rm --variants-of ins1 --except ins4',
          ],
          async run(args, api) {
            const dryRun = Boolean(args.flags['dry-run']);
            const variantsOf =
              typeof args.flags['variants-of'] === 'string' ? args.flags['variants-of'].trim() : '';

            if (variantsOf) {
              const slug = api.requireProject();
              const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
              const instruments = doc.instruments ?? [];
              if (!instruments.some((i) => i.id === variantsOf)) {
                api.fail(`Instrument "${variantsOf}" not found in project "${slug}".`, 1);
              }
              const exceptSet = new Set(parseCommaListFlag(args.flags.except));
              const descendants = collectDescendantIdsCli(instruments, variantsOf);
              const targets = descendants.filter((id) => !exceptSet.has(id));

              if (targets.length === 0) {
                const payload = {
                  revision: doc.revision,
                  entryId: null,
                  applied: 0,
                  dryRun,
                  variantsOf,
                  removed: [],
                };
                api.print(payload, () => `No variants to remove for ${variantsOf}.`);
                return;
              }

              const ops = targets.map((id) => ({ op: 'instrument.rm', id }));
              const res = await api.ops(ops, { dryRun });
              api.print({ ...res, variantsOf, removed: targets }, () =>
                dryRun
                  ? `dry-run at rev ${res.revision}: would remove ${targets.length} variant(s) of ${variantsOf} (${targets.join(', ')})`
                  : `removed ${targets.length} variant(s) of ${variantsOf} (${targets.join(', ')}) at rev ${res.revision}`,
              );
              return;
            }

            const id = args._[0];
            if (!id) api.fail('Usage: aus instrument rm <id> | --variants-of <insId> [--except id,...]', 2);
            const res = await api.ops([{ op: 'instrument.rm', id }], { dryRun });
            api.print(res, () =>
              dryRun ? `dry-run at rev ${res.revision}: instrument.rm ${id}` : `removed ${id} at rev ${res.revision}`,
            );
          },
        },

        patch: {
          summary: 'Print an instrument in @aus-patch 1 text form',
          usage: 'aus instrument patch <id> [--detail summary|full] [--doc] [--max-lines N] [--max-chars N] [--json]',
          examples: [
            'aus instrument patch ins1',
            'aus instrument patch ins1 --detail summary --doc',
          ],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Usage: aus instrument patch <id>', 2);
            const slug = api.requireProject();
            const qs = new URLSearchParams();
            if (typeof args.flags.detail === 'string') qs.set('detail', args.flags.detail);
            if (args.flags.doc) qs.set('doc', 'true');
            if (typeof args.flags['max-lines'] === 'string') qs.set('max_lines', args.flags['max-lines']);
            if (typeof args.flags['max-chars'] === 'string') qs.set('max_chars', args.flags['max-chars']);
            const qStr = qs.toString() ? `?${qs.toString()}` : '';
            let text;
            try {
              text = await api.getText(`projects/${encodeURIComponent(slug)}/instruments/${encodeURIComponent(id)}/patch.txt${qStr}`);
            } catch (err) {
              api.fail(err?.body?.message ?? err?.message ?? `Could not read patch for "${id}".`, 1);
            }
            api.print({ id, text }, () => text.trimEnd());
          },
        },

        apply: {
          summary: 'Apply an @aus-patch 1 file or stdin to create or update an instrument',
          usage: 'aus instrument apply <file|-> [--dry-run] [--expect-rev N] [--note "<summary>"] [--json]',
          details: [
            '**Patch lines left out of the submission stay UNCHANGED** (patch semantics: send only the lines you change).',
            '**Arrangement apply works the opposite way:** `aus arrange apply` DELETES elements printed in the window and left out of the submission.',
          ],
          examples: [
            'aus instrument apply bell.patch.txt --dry-run',
            'aus instrument apply bell.patch.txt --note "Softened bell attack"',
            'aus instrument apply - < sub.patch.txt',
          ],
          async run(args, api) {
            const file = args._[0];
            if (!file) api.fail('Usage: aus instrument apply <file|->', 2);
            const slug = api.requireProject();
            let text;
            try {
              text = readInputFileOrStdin(file);
            } catch (err) {
              api.fail(`Cannot read "${file}": ${err.message}`, 2);
            }

            const dryRun = Boolean(args.flags['dry-run']);
            const expectRevRaw = args.flags['expect-rev'];
            const expectedRevision = expectRevRaw !== undefined ? Number(expectRevRaw) : undefined;
            if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
              api.fail('Flag --expect-rev must be an integer.', 2);
            }
            const note = typeof args.flags.note === 'string' && args.flags.note.trim() ? args.flags.note.trim() : undefined;

            let res;
            try {
              res = await api.post(`projects/${encodeURIComponent(slug)}/text/patch/apply`, {
                text,
                dryRun,
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                ...(note ? { note } : {}),
                ...(api.actor ? { actor: api.actor } : {}),
              });
            } catch (err) {
              const body = err?.body;
              if (err?.status === 409 && body?.currentRevision !== undefined) {
                api.fail(`project changed (rev ${body.currentRevision}), re-read with aus status`, 1);
              }
              if (Array.isArray(body?.refusals) && body.refusals.length > 0) {
                api.fail(body.refusals.map(formatRefusalLine).join('\n'), 1);
              }
              api.fail(body?.message ?? err?.message ?? 'Patch apply failed.', 1);
            }

            api.print(res, () => {
              if (dryRun) {
                const detail = res.planSummary ? `\n  ${res.planSummary}` : '';
                return `dry-run at rev ${res.revision}: ${res.applied} op${res.applied === 1 ? '' : 's'}${detail}`;
              }
              if (res.applied === 0) {
                return `no changes at rev ${res.revision}`;
              }
              return `applied ${res.applied} op${res.applied === 1 ? '' : 's'} at rev ${res.revision - 1} → ${res.revision}`;
            });
          },
        },

        play: {
          summary: 'Render a sequence of notes (and optional --lyrics for voice instruments) to a 24-bit WAV',
          usage: 'aus instrument play <id> --notes "C4:1 E4:1 G4:2" [--lyrics "hello world"] [--bpm 120] --out x.wav [--json]',
          examples: [
            'aus instrument play ins1 --notes "C4:1 E4:1 G4:2" --out chord.wav',
            'aus instrument play ins1 --lyrics "hello world" --notes C4,D4,E4 --out vox.wav',
            'aus instrument play ins1 --notes "C4:1 E4:1 G4:2" --bpm 100 --out phrase.wav --json',
          ],
          async run(args, api) {
            const id = args._[0];
            const notes = typeof args.flags.notes === 'string' ? args.flags.notes : '';
            if (!id || !notes) {
              api.fail('Usage: aus instrument play <id> --notes "C4:1 E4:1 G4:2" [--lyrics "hello world"] [--bpm 120] --out x.wav', 2);
            }
            const slug = api.requireProject();
            const bpmRaw = args.flags.bpm;
            const bpm = bpmRaw !== undefined ? Number(bpmRaw) : undefined;
            if (bpm !== undefined && (!Number.isFinite(bpm) || bpm <= 0)) {
              api.fail('Flag --bpm must be a positive number.', 2);
            }
            const lyrics = typeof args.flags.lyrics === 'string' ? args.flags.lyrics : undefined;

            let wavBytes;
            try {
              wavBytes = await api.postBytes(`projects/${encodeURIComponent(slug)}/instruments/${encodeURIComponent(id)}/play`, {
                notes,
                ...(lyrics !== undefined ? { lyrics } : {}),
                ...(bpm !== undefined ? { bpm } : {}),
              });
            } catch (err) {
              api.fail(err?.body?.message ?? err?.message ?? 'Play render failed.', 1);
            }

            const outPath = typeof args.flags.out === 'string' ? args.flags.out : undefined;
            if (outPath) {
              const resolved = path.resolve(outPath);
              fs.mkdirSync(path.dirname(resolved), { recursive: true });
              const tmp = `${resolved}.tmp`;
              fs.writeFileSync(tmp, wavBytes);
              fs.renameSync(tmp, resolved);
            }

            api.print(
              {
                instrument: id,
                notes,
                ...(lyrics !== undefined ? { lyrics } : {}),
                ...(bpm !== undefined ? { bpm } : {}),
                ...(outPath ? { out: outPath } : {}),
                bytes: wavBytes.byteLength,
              },
              () => (outPath ? `wrote ${outPath} (${wavBytes.byteLength} bytes)` : `rendered ${wavBytes.byteLength} bytes`),
            );
          },
        },

        mutate: {
          summary: 'Grow deterministic mutated variants of an instrument',
          usage: 'aus instrument mutate <insId> --variants <1..12> [--amount 0.2] [--seed S] [--keep path,...] [--dry-run] [--expect-rev N] [--json]',
          examples: [
            'aus instrument mutate ins1 --variants 4 --amount 0.2 --seed 7',
            'aus instrument mutate ins1 --variants 3 --amount 0.35 --keep amp.env,filter.type --dry-run',
          ],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Usage: aus instrument mutate <insId> --variants N [--amount 0.2] [--seed S] [--keep path,...]', 2);
            const slug = api.requireProject();
            const variants = parseOptionalIntFlag(args.flags.variants, 'variants', api, 1, 1, 12);
            const amount = parseOptionalFloatFlag(args.flags.amount, 'amount', api, 0.2, 0, 1);
            const seed = parseOptionalIntFlag(args.flags.seed, 'seed', api, 1);
            const keep = parseCommaListFlag(args.flags.keep);
            const dryRun = Boolean(args.flags['dry-run']);
            const expectedRevision = parseOptionalExpectRev(args.flags, api);

            let res;
            try {
              res = await api.post(`projects/${encodeURIComponent(slug)}/instruments/${encodeURIComponent(id)}/mutate`, {
                variants,
                amount,
                seed,
                keep,
                dryRun,
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                ...(api.actor ? { actor: api.actor } : {}),
              });
            } catch (err) {
              const body = err?.body;
              if (err?.status === 409 && body?.currentRevision !== undefined) {
                api.fail(`project changed (rev ${body.currentRevision}), re-read with aus status`, 1);
              }
              api.fail(body?.message ?? err?.message ?? 'Instrument mutate failed.', 1);
            }

            api.print(res, () => {
              const header = dryRun
                ? `dry-run mutate ${id} (${res.variants.length} variant${res.variants.length === 1 ? '' : 's'}, amount=${amount}, seed=${seed}) at rev ${res.revision}:`
                : `mutated ${id} -> ${res.variants.length} variant${res.variants.length === 1 ? '' : 's'} (amount=${amount}, seed=${seed}) at rev ${res.revision}:`;
              const lines = [header];
              for (const v of res.variants) {
                lines.push(`  ${v.id} "${v.name}" (seed=${v.seed} gen=${v.generation}, ${v.deltas.length} param delta${v.deltas.length === 1 ? '' : 's'})`);
                if (dryRun) {
                  lines.push(...formatVariantDeltas(v.deltas));
                }
              }
              return lines.join('\n');
            });
          },
        },

        breed: {
          summary: 'Breed two instruments of the same engine via crossover and small mutation',
          usage: 'aus instrument breed <a> <b> [--variants <1..12>] [--mix 0.5] [--seed S] [--dry-run] [--expect-rev N] [--json]',
          examples: [
            'aus instrument breed ins1 ins2 --variants 4 --mix 0.5 --seed 11',
            'aus instrument breed ins1 ins2 --variants 2 --dry-run --json',
          ],
          async run(args, api) {
            const parentA = args._[0];
            const parentB = args._[1];
            if (!parentA || !parentB) {
              api.fail('Usage: aus instrument breed <a> <b> [--variants N] [--mix 0.5] [--seed S]', 2);
            }
            const slug = api.requireProject();
            const variants = parseOptionalIntFlag(args.flags.variants, 'variants', api, 1, 1, 12);
            const mix = parseOptionalFloatFlag(args.flags.mix, 'mix', api, 0.5, 0, 1);
            const seed = parseOptionalIntFlag(args.flags.seed, 'seed', api, 1);
            const dryRun = Boolean(args.flags['dry-run']);
            const expectedRevision = parseOptionalExpectRev(args.flags, api);

            let res;
            try {
              res = await api.post(`projects/${encodeURIComponent(slug)}/instruments/breed`, {
                parentA,
                parentB,
                variants,
                mix,
                seed,
                dryRun,
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                ...(api.actor ? { actor: api.actor } : {}),
              });
            } catch (err) {
              const body = err?.body;
              if (err?.status === 409 && body?.currentRevision !== undefined) {
                api.fail(`project changed (rev ${body.currentRevision}), re-read with aus status`, 1);
              }
              if (body?.error === 'engine_mismatch') {
                api.fail(`engine_mismatch: ${body.message ?? 'Parents must use the same engine.'}`, 1);
              }
              api.fail(body?.message ?? err?.message ?? 'Instrument breed failed.', 1);
            }

            api.print(res, () => {
              const header = dryRun
                ? `dry-run breed ${parentA} × ${parentB} (${res.variants.length} variant${res.variants.length === 1 ? '' : 's'}, mix=${mix}, seed=${seed}) at rev ${res.revision}:`
                : `bred ${parentA} × ${parentB} -> ${res.variants.length} variant${res.variants.length === 1 ? '' : 's'} (mix=${mix}, seed=${seed}) at rev ${res.revision}:`;
              const lines = [header];
              for (const v of res.variants) {
                lines.push(`  ${v.id} "${v.name}" (seed=${v.seed} gen=${v.generation}, ${v.deltas.length} param delta${v.deltas.length === 1 ? '' : 's'})`);
                if (dryRun) {
                  lines.push(...formatVariantDeltas(v.deltas));
                }
              }
              return lines.join('\n');
            });
          },
        },

        evolve: {
          summary: 'Evolve an instrument toward a target sample or slice using a (μ,λ) strategy',
          usage: 'aus instrument evolve <insId> --to <smpId>[:<slcId>] [--budget 200] [--population 12] [--seed S] [--note <pitch>] [--dry-run] [--expect-rev N] [--json]',
          examples: [
            'aus instrument evolve ins1 --to smp1 --budget 120 --seed 5',
            'aus instrument evolve ins1 --to smp2:slc1 --note A3 --budget 200 --population 12',
          ],
          async run(args, api) {
            const id = args._[0];
            const toRaw = typeof args.flags.to === 'string' ? args.flags.to.trim() : '';
            if (!id || !toRaw) {
              api.fail('Usage: aus instrument evolve <insId> --to <smpId>[:<slcId>] [--budget 200] [--population 12] [--seed S] [--note <pitch>]', 2);
            }
            const [sampleId, sliceId] = toRaw.split(':');
            if (!sampleId) {
              api.fail(`Invalid --to target "${toRaw}"; expected <smpId> or <smpId>:<slcId>.`, 2);
            }
            const slug = api.requireProject();
            const budget = parseOptionalIntFlag(args.flags.budget, 'budget', api, 200, 1, 400);
            const population = parseOptionalIntFlag(args.flags.population, 'population', api, 12, 2, 64);
            const seed = parseOptionalIntFlag(args.flags.seed, 'seed', api, 1);
            const note = typeof args.flags.note === 'string' && args.flags.note.trim() ? args.flags.note.trim() : undefined;
            const dryRun = Boolean(args.flags['dry-run']);
            const expectedRevision = parseOptionalExpectRev(args.flags, api);

            let res;
            try {
              res = await api.post(`projects/${encodeURIComponent(slug)}/instruments/${encodeURIComponent(id)}/evolve`, {
                sampleId,
                ...(sliceId ? { sliceId } : {}),
                budget,
                population,
                seed,
                ...(note !== undefined ? { note } : {}),
                dryRun,
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
                ...(api.actor ? { actor: api.actor } : {}),
              });
            } catch (err) {
              const body = err?.body;
              if (err?.status === 409 && body?.currentRevision !== undefined) {
                api.fail(`project changed (rev ${body.currentRevision}), re-read with aus status`, 1);
              }
              api.fail(body?.message ?? err?.message ?? 'Instrument evolve failed.', 1);
            }

            api.print(res, () => {
              const lines = [];
              for (const p of res.progress ?? []) {
                lines.push(`gen ${p.gen} best ${Number(p.best).toFixed(3)}`);
              }
              const startStr = Number(res.startDistance).toFixed(3);
              const finalStr = Number(res.finalDistance).toFixed(3);
              if (!res.improved) {
                lines.push(`evolve ${id} -> ${res.target}: distance ${startStr} -> ${finalStr} (${res.evaluations} evals) — did not beat start; no instrument created`);
                return lines.join('\n');
              }
              if (dryRun) {
                lines.push(`dry-run evolve ${id} -> ${res.target}: distance ${startStr} -> ${finalStr} (${res.evaluations} evals) -> would create ${res.created} "${res.name}" at rev ${res.revision}`);
                lines.push(...formatVariantDeltas(res.deltas));
                return lines.join('\n');
              }
              lines.push(`evolved ${id} -> ${res.created} "${res.name}" (target=${res.target} note=${res.note} distance ${startStr} -> ${finalStr}, ${res.evaluations} evals) at rev ${res.revision}`);
              return lines.join('\n');
            });
          },
        },

        variants: {
          summary: 'List the variant lineage tree for an instrument with distances and likes',
          usage: 'aus instrument variants <insId> [--project <slug>] [--json]',
          examples: ['aus instrument variants ins1', 'aus instrument variants ins1 --json'],
          async run(args, api) {
            const id = args._[0];
            if (!id) api.fail('Usage: aus instrument variants <insId>', 2);
            const slug = api.requireProject();
            let res;
            try {
              res = await api.get(`projects/${encodeURIComponent(slug)}/instruments/${encodeURIComponent(id)}/variants`);
            } catch (err) {
              api.fail(err?.body?.message ?? err?.message ?? `Instrument "${id}" not found.`, 1);
            }
            api.print(res, () => {
              const lines = [];
              if (Array.isArray(res.parents) && res.parents.length > 0) {
                lines.push(`# parents: ${res.parents.join(', ')}`);
              }
              if (res.tree) {
                lines.push(...formatVariantTreeLines(res.tree));
              }
              return lines.join('\n');
            });
          },
        },
      },
    },

    preset: {
      summary: 'Browse and inspect built-in synth presets',
      verbs: {
        ls: {
          summary: 'List built-in synth presets',
          usage: 'aus preset ls [--engine <kind>] [--tag <tag>] [--json]',
          examples: ['aus preset ls', 'aus preset ls --tag drum', 'aus preset ls --engine fm --json'],
          async run(args, api) {
            const qs = new URLSearchParams();
            if (typeof args.flags.engine === 'string' && args.flags.engine.trim()) qs.set('engine', args.flags.engine.trim());
            if (typeof args.flags.tag === 'string' && args.flags.tag.trim()) qs.set('tag', args.flags.tag.trim());
            const q = qs.toString() ? `?${qs.toString()}` : '';
            const res = await api.get(`presets${q}`);
            const presets = res.presets ?? [];
            api.print({ presets }, () => {
              if (presets.length === 0) return 'No presets found.';
              return presets
                .map((p) => `${p.id.padEnd(16)} "${p.name}"  engine=${p.engine.padEnd(12)} tags=${(p.tags ?? []).join(',')}`)
                .join('\n');
            });
          },
        },

        show: {
          summary: 'Show a preset definition and its parameters',
          usage: 'aus preset show <name> [--json]',
          examples: ['aus preset show fm-bell', 'aus preset show "808 kick" --json'],
          async run(args, api) {
            const name = args._[0];
            if (!name) api.fail('Usage: aus preset show <name>', 2);
            let preset;
            try {
              preset = await api.get(`presets/${encodeURIComponent(name)}`);
            } catch (err) {
              api.fail(err?.body?.message ?? err?.message ?? `Preset "${name}" not found.`, 1);
            }
            api.print(preset, () => {
              const lines = [
                `${preset.id} — "${preset.name}" (engine=${preset.engine})`,
                `tags: ${(preset.tags ?? []).join(', ')}`,
              ];
              if (preset.notes) lines.push(`notes: ${preset.notes}`);
              lines.push('params:');
              for (const [k, v] of Object.entries(preset.params ?? {})) {
                lines.push(`  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
              }
              return lines.join('\n');
            });
          },
        },
      },
    },

    kit: {
      summary: 'Create sampler drum kits from sliced samples',
      verbs: {
        new: {
          summary: 'Build a sampler kit instrument mapping a sample\'s slices chromatically from C1',
          usage: 'aus kit new --from <smpId> [--name "<name>"] [--start-note C1] [--dry-run] [--expect-rev N] [--project <slug>] [--json]',
          examples: [
            'aus kit new --from smp1',
            'aus kit new --from smp1 --name "Break kit" --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const sampleId = typeof args.flags.from === 'string' ? args.flags.from.trim() : '';
            if (!sampleId) {
              api.fail('Usage: aus kit new --from <smpId> [--name "<name>"]', 2);
            }

            const startNoteStr = typeof args.flags['start-note'] === 'string' ? args.flags['start-note'] : 'C1';
            const startMidi = parsePitchMidi(startNoteStr);
            if (startMidi === null) {
              api.fail(`Invalid --start-note "${startNoteStr}"; expected a pitch like C1.`, 2);
            }

            const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
            const sample = (doc.samples ?? []).find((s) => s.id === sampleId);
            if (!sample) {
              api.fail(`Sample "${sampleId}" was not found in project "${slug}".`, 1);
            }
            if (!Array.isArray(sample.slices) || sample.slices.length === 0) {
              api.fail(`Sample "${sampleId}" has no slices; run "aus slice auto ${sampleId}" first.`, 1);
            }

            const map = {};
            const sortedSlices = [...sample.slices].sort((a, b) => a.startSec - b.startSec);
            for (let i = 0; i < sortedSlices.length; i++) {
              const midi = startMidi + i;
              if (midi > 127) break;
              const sl = sortedSlices[i];
              map[formatPitchMidi(midi)] = {
                slice: sl.id,
                ...(sl.gainDb !== undefined ? { gainDb: sl.gainDb } : {}),
              };
            }

            const name =
              typeof args.flags.name === 'string' && args.flags.name.trim()
                ? args.flags.name.trim()
                : `${sample.name} kit`;
            const dryRun = Boolean(args.flags['dry-run']);
            const res = await api.ops(
              [
                {
                  op: 'instrument.add',
                  name,
                  engine: 'sampler',
                  params: {
                    sample: sampleId,
                    map,
                  },
                },
              ],
              { dryRun },
            );
            const newId = res.diff?.added?.[0] ?? Object.values(res.newIds ?? {})[0] ?? '?';
            const keys = Object.keys(map);
            api.print({ ...res, id: newId, sampleId, map }, () => {
              const verb = dryRun ? 'dry-run kit' : 'created kit';
              return `${verb} ${newId} "${name}" from ${sampleId} (${keys.length} slices mapped ${keys[0]}..${keys[keys.length - 1]}) at rev ${res.revision}`;
            });
          },
        },
      },
    },
  },
};
