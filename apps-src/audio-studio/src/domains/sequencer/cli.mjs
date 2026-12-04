// Plain ESM CLI module for the sequencer domain (patterns and notes).
// Shared-by-copy token parser matching docs/TEXT-FORMATS.md §0 & §1.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { patternUsesWam, WAM_PITCH_WARNING } from '../../shared/wam-pitch-warning.mjs';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const LETTER_SEMITONES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function cleanNum(n) {
  const r = Math.round(n * 1_000_000) / 1_000_000;
  return Number.isInteger(r) ? String(r) : String(r);
}

function parsePitch(token) {
  const s = String(token).trim();
  const midiMatch = /^m(\d+)$/i.exec(s);
  if (midiMatch) {
    const midi = Number(midiMatch[1]);
    if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
      throw new Error(`Pitch "${token}" is outside MIDI range 0..127`);
    }
    return midi;
  }
  const m = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(s);
  if (!m) throw new Error(`Invalid pitch "${token}"`);
  let semitone = LETTER_SEMITONES[m[1].toUpperCase()];
  if (m[2] === '#') semitone += 1;
  else if (m[2] === 'b') semitone -= 1;
  const midi = (Number(m[3]) + 1) * 12 + semitone;
  if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
    throw new Error(`Pitch "${token}" is outside MIDI range 0..127`);
  }
  return midi;
}

function formatPitch(midi) {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  return `${NOTE_NAMES[clamped % 12]}${Math.floor(clamped / 12) - 1}`;
}

function parsePosition(token, beatsPerBar = 4) {
  const s = String(token).trim();
  const m = /^@?(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) throw new Error(`Invalid musical position "${token}" (expected @<bar>:<beat>)`);
  const bar = Number(m[1]);
  const beat = Number(m[2]);
  if (!Number.isInteger(bar) || bar < 1 || !Number.isFinite(beat) || beat < 1) {
    throw new Error(`Musical position "${token}" must have bar >= 1 and beat >= 1`);
  }
  return (bar - 1) * beatsPerBar + (beat - 1);
}

function formatPosition(beatPos, beatsPerBar = 4) {
  const safe = Math.max(0, Math.round(beatPos * 1_000_000) / 1_000_000);
  const bar = Math.floor(safe / beatsPerBar) + 1;
  const beatInBar = safe - (bar - 1) * beatsPerBar + 1;
  return `@${bar}:${cleanNum(beatInBar)}`;
}

function parseDuration(token, beatsPerBar = 4) {
  const s = String(token).trim();
  const m = /^(\d+(?:\.\d+)?)(bar|b)$/i.exec(s);
  if (!m) throw new Error(`Invalid duration "${token}" (expected <n>b or <n>bar)`);
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`Duration "${token}" must be positive`);
  }
  return m[2].toLowerCase() === 'bar' ? val * beatsPerBar : val;
}

function formatDuration(durBeats, beatsPerBar = 4) {
  const bars = durBeats / beatsPerBar;
  if (bars >= 1 && Math.abs(bars - Math.round(bars)) < 1e-6) {
    return `${Math.round(bars)}bar`;
  }
  return `${cleanNum(durBeats)}b`;
}

function parseVelocity(token) {
  const s = String(token).trim();
  const m = /^v?(\d+(?:\.\d+)?)$/i.exec(s);
  if (!m) throw new Error(`Invalid velocity "${token}" (expected v0.00..v1.00)`);
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v < 0 || v > 1) {
    throw new Error(`Velocity "${token}" must be in range 0..1`);
  }
  return v;
}

function parseNoteSpec(spec, beatsPerBar = 4) {
  const trimmed = String(spec).trim();
  const compact = /^([^\s@/]+)@([^\s/]+)\/([^\s]+)(?:\s+([^\s]+))?$/.exec(trimmed);
  if (compact) {
    return {
      pitch: parsePitch(compact[1]),
      startBeat: parsePosition(`@${compact[2]}`, beatsPerBar),
      durBeats: parseDuration(compact[3], beatsPerBar),
      velocity: compact[4] !== undefined ? parseVelocity(compact[4]) : 0.8,
    };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length === 3 || parts.length === 4) {
    return {
      pitch: parsePitch(parts[0]),
      startBeat: parsePosition(parts[1], beatsPerBar),
      durBeats: parseDuration(parts[2], beatsPerBar),
      velocity: parts[3] !== undefined ? parseVelocity(parts[3]) : 0.8,
    };
  }
  throw new Error(`Invalid note spec "${spec}" (expected e.g. "E1@1:1/0.5b v0.9")`);
}

function flagString(flags, key) {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[v.length - 1]);
  return undefined;
}

function isDryRun(flags) {
  return Boolean(flags['dry-run']);
}

async function fetchProjectDoc(api) {
  const slug = api.requireProject();
  const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
  const beatsPerBar = doc?.tempo?.sig?.[0] ?? 4;
  return { slug, doc, beatsPerBar };
}

export default {
  nouns: {
    pattern: {
      summary: 'Manage note patterns in the current project',
      verbs: {
        ls: {
          summary: 'List all patterns',
          usage: 'aus pattern ls [--json]',
          examples: ['aus pattern ls', 'aus pattern ls --json'],
          async run(_args, api) {
            const { doc, beatsPerBar } = await fetchProjectDoc(api);
            const patterns = doc.patterns ?? [];
            api.print(patterns, () => {
              if (patterns.length === 0) return 'No patterns.';
              return patterns
                .map((p) => {
                  const inst = p.instrumentId ? ` inst=${p.instrumentId}` : '';
                  return `${p.id} "${p.name}"${inst} len=${formatDuration(p.lengthBeats, beatsPerBar)} notes=${p.notes.length}`;
                })
                .join('\n');
            });
          },
        },

        new: {
          summary: 'Create a new pattern',
          usage: 'aus pattern new --name <name> --len <dur> [--inst <insId>] [--lyrics "<text>"] [--dry-run] [--json]',
          examples: [
            'aus pattern new --name "Bass riff" --len 2bar --inst ins1',
            'aus pattern new --name "Hook vocal" --len 2bar --inst ins2 --lyrics "one two three four"',
          ],
          async run(args, api) {
            const { beatsPerBar } = await fetchProjectDoc(api);
            const name = flagString(args.flags, 'name') ?? args._[0];
            const lenTok = flagString(args.flags, 'len') ?? '1bar';
            const inst = flagString(args.flags, 'inst');
            const lyrics = flagString(args.flags, 'lyrics');
            if (!name) api.fail('Missing --name for new pattern.', 2);

            let lengthBeats;
            try {
              lengthBeats = parseDuration(lenTok, beatsPerBar);
            } catch (err) {
              api.fail(err.message, 2);
            }

            const op = { op: 'pattern.add', name, lengthBeats };
            if (inst) op.instrumentId = inst;
            if (lyrics !== undefined && lyrics.trim()) op.lyrics = lyrics.trim();

            const res = await api.ops([op], { dryRun: isDryRun(args.flags) });
            const patId = res.newIds?.['+0'] ?? res.diff?.added?.[0] ?? 'pat';
            api.print(res, () =>
              res.dryRun
                ? `dry-run at rev ${res.revision}: pattern.add "${name}" len=${formatDuration(lengthBeats, beatsPerBar)} -> ${patId}`
                : `created ${patId} "${name}" len=${formatDuration(lengthBeats, beatsPerBar)} (rev ${res.revision})`,
            );
          },
        },

        show: {
          summary: 'Show a pattern and its notes',
          usage: 'aus pattern show <patId> [--json]',
          examples: ['aus pattern show pat1', 'aus pattern show pat1 --json'],
          async run(args, api) {
            const patId = args._[0];
            if (!patId) api.fail('Usage: aus pattern show <patId>', 2);
            const { doc, beatsPerBar } = await fetchProjectDoc(api);
            const pat = (doc.patterns ?? []).find((p) => p.id === patId);
            if (!pat) api.fail(`Pattern "${patId}" not found.`, 1);

            api.print(pat, () => {
              const inst = pat.instrumentId ? ` inst=${pat.instrumentId}` : '';
              const header = `pattern ${pat.id} "${pat.name}"${inst} len=${formatDuration(pat.lengthBeats, beatsPerBar)} notes=${pat.notes.length}`;
              const lines = [header];
              if (pat.lyrics) {
                lines.push(`  lyrics ${JSON.stringify(pat.lyrics)}`);
              }
              const sorted = [...pat.notes].sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
              for (const n of sorted) {
                lines.push(
                  `  ${n.id} ${formatPitch(n.pitch)} ${formatPosition(n.startBeat, beatsPerBar)} ${formatDuration(n.durBeats, beatsPerBar)} v${n.velocity.toFixed(2)}`,
                );
              }
              return lines.join('\n');
            });
          },
        },

        set: {
          summary: 'Update a pattern name, length, default instrument, or lyrics',
          usage: 'aus pattern set <patId> [--name <name>] [--len <dur>] [--inst <insId|none>] [--lyrics "<text>"|""] [--dry-run] [--json]',
          examples: [
            'aus pattern set pat1 --len 4bar',
            'aus pattern set pat1 --name "Hook" --inst ins2',
            'aus pattern set pat3 --lyrics "lift it, lock it"',
          ],
          async run(args, api) {
            const patId = args._[0];
            if (!patId) api.fail('Usage: aus pattern set <patId> [--name ...] [--len ...] [--inst ...] [--lyrics ...]', 2);
            const { beatsPerBar } = await fetchProjectDoc(api);
            const op = { op: 'pattern.set', id: patId };
            const name = flagString(args.flags, 'name');
            const lenTok = flagString(args.flags, 'len');
            const inst = flagString(args.flags, 'inst');
            const lyrics = flagString(args.flags, 'lyrics');

            if (name !== undefined) op.name = name;
            if (lenTok !== undefined) {
              try {
                op.lengthBeats = parseDuration(lenTok, beatsPerBar);
              } catch (err) {
                api.fail(err.message, 2);
              }
            }
            if (inst !== undefined) {
              op.instrumentId = inst === 'none' || inst === '' ? null : inst;
            }
            if (lyrics !== undefined) {
              op.lyrics = lyrics.trim() === '' ? null : lyrics.trim();
            }
            if (Object.keys(op).length <= 2) {
              api.fail('Specify at least one of --name, --len, --inst, or --lyrics.', 2);
            }

            const res = await api.ops([op], { dryRun: isDryRun(args.flags) });
            api.print(res, () =>
              res.dryRun
                ? `dry-run at rev ${res.revision}: pattern.set ${patId}`
                : `updated ${patId} (rev ${res.revision})`,
            );
          },
        },

        lyrics: {
          summary: 'Set or clear lyrics on a pattern (one syllable per note; "-" holds vowel, "_" rests)',
          usage: 'aus pattern lyrics <patId> "<text>" [--clear] [--dry-run] [--json]',
          examples: [
            'aus pattern lyrics pat3 "lift it, lock it, drop the beat"',
            'aus pattern lyrics pat3 "one two three four"',
            'aus pattern lyrics pat3 --clear',
          ],
          async run(args, api) {
            const patId = args._[0];
            const clear = Boolean(args.flags.clear);
            const text = args._.slice(1).join(' ');
            if (!patId || (!clear && args._.length < 2)) {
              api.fail('Usage: aus pattern lyrics <patId> "<text>" | aus pattern lyrics <patId> --clear', 2);
            }
            const value = clear || text.trim() === '' ? null : text.trim();
            const res = await api.ops([{ op: 'pattern.set', id: patId, lyrics: value }], {
              dryRun: isDryRun(args.flags),
            });
            api.print(res, () => {
              if (res.dryRun) {
                return value === null
                  ? `dry-run at rev ${res.revision}: clear lyrics on ${patId}`
                  : `dry-run at rev ${res.revision}: set lyrics on ${patId} to ${JSON.stringify(value)}`;
              }
              return value === null
                ? `cleared lyrics on ${patId} (rev ${res.revision})`
                : `set lyrics on ${patId} (rev ${res.revision})`;
            });
          },
        },

        rm: {
          summary: 'Remove an unused pattern',
          usage: 'aus pattern rm <patId> [--dry-run] [--json]',
          examples: ['aus pattern rm pat2'],
          async run(args, api) {
            const patId = args._[0];
            if (!patId) api.fail('Usage: aus pattern rm <patId>', 2);
            const res = await api.ops([{ op: 'pattern.rm', id: patId }], { dryRun: isDryRun(args.flags) });
            api.print(res, () =>
              res.dryRun
                ? `dry-run at rev ${res.revision}: pattern.rm ${patId}`
                : `removed ${patId} (rev ${res.revision})`,
            );
          },
        },
      },
    },

    note: {
      summary: 'Add, modify, or remove notes inside a pattern',
      verbs: {
        add: {
          summary: 'Add one or more notes to a pattern (supports sharps/flats like Bb3 and fractional beats like 1:2.5)',
          usage: 'aus note add <patId> "<pitch>@<bar>:<beat>/<dur> [v<vel>]" ... [--pitch-expression <text>] [--dry-run] [--json]',
          examples: [
            'aus note add pat1 "E1@1:1/0.5b v0.9" "G1@1:2.5/0.5b v0.7"',
            'aus note add pat1 "Bb3@1:1/1bar v0.85"',
          ],
          async run(args, api) {
            const [patId, ...specs] = args._;
            if (!patId || specs.length === 0) {
              api.fail('Usage: aus note add <patId> "<pitch>@<bar>:<beat>/<dur> [v<vel>]" ...', 2);
            }
            const { doc, beatsPerBar } = await fetchProjectDoc(api);
            const notes = [];
            for (const spec of specs) {
              try {
                notes.push(parseNoteSpec(spec, beatsPerBar));
              } catch (err) {
                api.fail(err.message, 2);
              }
            }
            const pitchExpression = flagString(args.flags, 'pitch-expression');
            if (args.flags['pitch-expression'] !== undefined && pitchExpression === undefined) api.fail('--pitch-expression requires text.', 2);
            if (pitchExpression !== undefined) for (const note of notes) note.pitchExpression = pitchExpression;

            const res = await api.ops([{ op: 'note.add', patternId: patId, notes }], {
              dryRun: isDryRun(args.flags),
            });
            if (!api.batch && pitchExpression !== undefined && patternUsesWam(doc, patId)) api.stderr?.write(`warning: ${WAM_PITCH_WARNING}\n`);
            api.print(res, () =>
              res.dryRun
                ? `dry-run at rev ${res.revision}: note.add ${notes.length} note(s) to ${patId}`
                : `added ${notes.length} note(s) to ${patId} (rev ${res.revision})`,
            );
          },
        },

        clear: {
          summary: 'Remove every note from a pattern in one operation',
          usage: 'aus note clear <patId> [--dry-run] [--json]',
          examples: ['aus note clear pat1'],
          async run(args, api) {
            const patId = args._[0];
            if (!patId) api.fail('Usage: aus note clear <patId>', 2);
            const res = await api.ops([{ op: 'note.clear', patternId: patId }], { dryRun: isDryRun(args.flags) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}cleared notes in ${patId} (rev ${res.revision})`);
          },
        },

        replace: {
          summary: 'Replace every note in a pattern atomically',
          usage: 'aus note replace <patId> <tokens...> | --from-file <path> [--dry-run] [--json]',
          details: ['--from-file reads one note token per line; blank lines are ignored.'],
          examples: ['aus note replace pat1 "C4@1:1/1b" "E4@1:2/1b"', 'aus note replace pat1 --from-file notes.txt'],
          async run(args, api) {
            const patId = args._[0];
            const fromFile = flagString(args.flags, 'from-file');
            if (!patId) api.fail('Usage: aus note replace <patId> <tokens...> | --from-file <path>', 2);
            if (fromFile && args._.length > 1) api.fail('Use either note tokens or --from-file, not both.', 2);
            if (!fromFile && args._.length < 2) api.fail('Provide note tokens or --from-file <path>.', 2);
            let specs = args._.slice(1);
            if (fromFile) {
              try {
                const text = await readFile(path.resolve(api.cwd || process.cwd(), fromFile), 'utf8');
                specs = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
              } catch (err) {
                api.fail(`Cannot read note file "${fromFile}": ${err.message}`, 1);
              }
            }
            const { beatsPerBar } = await fetchProjectDoc(api);
            let notes;
            try {
              notes = specs.map((spec) => parseNoteSpec(spec, beatsPerBar));
            } catch (err) {
              api.fail(err.message, 2);
            }
            const res = await api.ops([{ op: 'note.replace', patternId: patId, notes }], { dryRun: isDryRun(args.flags) });
            api.print(res, () => `${res.dryRun ? 'dry-run: ' : ''}replaced notes in ${patId} with ${notes.length} note(s) (rev ${res.revision})`);
          },
        },

        set: {
          summary: 'Modify a note pitch, position, duration, or velocity',
          usage: 'aus note set [patId] <noteId> [--pitch <p>] [--pos <[@]b:bt>] [--at <[@]b:bt>] [--dur <d>] [--vel <v>] [--pitch-expression <text>] [--clear-pitch-expression] [--dry-run] [--json]',
          examples: [
            'aus note set pat1 n3 --pitch Bb3 --vel v0.85',
            'aus note set n3 --pos 1:3 --dur 1b',
            'aus note set pat1 n3 --at 1:3 --dur 1b',
          ],
          async run(args, api) {
            let patternId;
            let noteId;
            if (args._.length >= 2) {
              patternId = args._[0];
              noteId = args._[1];
            } else if (args._.length === 1) {
              noteId = args._[0];
            } else {
              api.fail('Usage: aus note set [patId] <noteId> [--pitch ...] [--pos|--at ...] [--dur ...] [--vel ...]', 2);
            }

            const { doc, beatsPerBar } = await fetchProjectDoc(api);
            const op = { op: 'note.set', id: noteId };
            if (patternId) op.patternId = patternId;

            const pitchTok = flagString(args.flags, 'pitch');
            const posFlag = flagString(args.flags, 'pos');
            const atFlag = flagString(args.flags, 'at');
            if (posFlag !== undefined && atFlag !== undefined) {
              api.fail('Specify either --pos or --at, not both.', 2);
            }
            const posTok = posFlag ?? atFlag;
            const durTok = flagString(args.flags, 'dur');
            const velTok = flagString(args.flags, 'vel');
            const pitchExpression = flagString(args.flags, 'pitch-expression');
            if (args.flags['pitch-expression'] !== undefined && pitchExpression === undefined) api.fail('--pitch-expression requires text.', 2);
            if (pitchExpression !== undefined && args.flags['clear-pitch-expression']) api.fail('Choose --pitch-expression or --clear-pitch-expression.', 2);
            if (pitchExpression !== undefined) op.pitchExpression = pitchExpression;
            if (args.flags['clear-pitch-expression']) op.pitchExpression = null;

            try {
              if (pitchTok !== undefined) op.pitch = parsePitch(pitchTok);
              if (posTok !== undefined) op.startBeat = parsePosition(posTok, beatsPerBar);
              if (durTok !== undefined) op.durBeats = parseDuration(durTok, beatsPerBar);
              if (velTok !== undefined) op.velocity = parseVelocity(velTok);
            } catch (err) {
              api.fail(err.message, 2);
            }

            const baseKeys = patternId ? 3 : 2;
            if (Object.keys(op).length <= baseKeys) {
              api.fail('Specify at least one of --pitch, --pos/--at, --dur, or --vel.', 2);
            }

            const res = await api.ops([op], { dryRun: isDryRun(args.flags) });
            const actualPattern = patternId ?? doc.patterns?.find(pattern => pattern.notes?.some(note => note.id === noteId))?.id;
            if (!api.batch && pitchExpression !== undefined && actualPattern && patternUsesWam(doc, actualPattern)) api.stderr?.write(`warning: ${WAM_PITCH_WARNING}\n`);
            api.print(res, () =>
              res.dryRun
                ? `dry-run at rev ${res.revision}: note.set ${noteId}`
                : `updated ${noteId} (rev ${res.revision})`,
            );
          },
        },

        rm: {
          summary: 'Remove one or more notes',
          usage: 'aus note rm [patId] <noteId...> [--dry-run] [--json]',
          examples: ['aus note rm pat1 n3 n4', 'aus note rm n3'],
          async run(args, api) {
            if (args._.length === 0) {
              api.fail('Usage: aus note rm [patId] <noteId...>', 2);
            }
            let patternId;
            let ids;
            if (args._.length >= 2 && args._[0].startsWith('pat')) {
              patternId = args._[0];
              ids = args._.slice(1);
            } else {
              ids = [...args._];
            }
            const op = ids.length === 1
              ? { op: 'note.rm', id: ids[0], ...(patternId ? { patternId } : {}) }
              : { op: 'note.rm', ids, ...(patternId ? { patternId } : {}) };

            const res = await api.ops([op], { dryRun: isDryRun(args.flags) });
            api.print(res, () =>
              res.dryRun
                ? `dry-run at rev ${res.revision}: note.rm ${ids.join(', ')}`
                : `removed ${ids.join(', ')} (rev ${res.revision})`,
            );
          },
        },
      },
    },
  },
};
