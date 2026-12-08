import fs from 'node:fs/promises';
import path from 'node:path';
import { parseCliArgs } from './args.mjs';
import { validateFlags } from './main.mjs';
import { loadCliRegistry } from './registry.mjs';
import { hasWamPitchExpressions, patternUsesWam, WAM_PITCH_WARNING } from '../shared/wam-pitch-warning.mjs';

const SUPPORTED = new Set([
  'pattern:new', 'pattern:lyrics',
  'essence:apply',
  'clip:add', 'clip:set', 'clip:rm', 'lane:add', 'lane:set',
  'auto:set', 'mix:master', 'mix:bus', 'section:add', 'section:set', 'section:rm',
]);
const CREATES = new Set(['pattern:new', 'instrument:new', 'clip:add', 'lane:add', 'section:add']);

// Shell-like quoting without expansion or execution. A # outside quotes starts a comment.
function tokenize(line) {
  const tokens = [];
  let word = '', quote = '', started = false, escaped = false;
  for (const ch of line) {
    if (escaped) { word += ch; escaped = false; started = true; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; started = true; continue; }
    if (quote) { if (ch === quote) quote = ''; else word += ch; started = true; continue; }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (ch === '#') break;
    if (/\s/.test(ch)) { if (started) tokens.push(word); word = ''; started = false; continue; }
    word += ch; started = true;
  }
  if (quote || escaped) throw new Error('Unterminated quote or escape.');
  if (started) tokens.push(word);
  return tokens;
}

async function readInput(file, cwd) {
  if (file !== '-') return fs.readFile(path.resolve(cwd, file), 'utf8');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function runBatch(args, api) {
  const file = args._[0];
  if (!file || args._.length !== 1) api.fail('Usage: aus batch <file|-> [--dry-run].', 2);
  let source;
  try { source = await readInput(file, api.cwd); } catch (err) { api.fail(`Cannot read batch input: ${err.message}`, 2); }
  const slug = api.requireProject();
  const docPath = `projects/${encodeURIComponent(slug)}`;
  const doc = await api.get(docPath);
  const registry = await loadCliRegistry();
  const ops = [], opLines = [], summaries = [];
  // On failure only, bisect the prefix with dry runs so a later schema error
  // cannot hide an earlier runtime refusal. Successful batches need one write.
  async function firstFailure(knownError) {
    let low = 1, high = ops.length, failure = knownError;
    if (!high) return null;
    if (!failure) {
      try { await api.ops(ops, { dryRun: true, expectedRevision: doc.revision }); return null; }
      catch (err) { failure = err; }
    }
    if (failure?.body?.error !== 'op_invalid') throw failure;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      try {
        await api.ops(ops.slice(0, middle), { dryRun: true, expectedRevision: doc.revision });
        low = middle + 1;
      } catch (err) {
        if (err?.body?.error !== 'op_invalid') throw err;
        failure = err;
        high = middle;
      }
    }
    return { line: opLines[low - 1], error: failure };
  }
  let last;
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = index + 1;
    try {
      let tokens = tokenize(raw);
      if (!tokens.length) continue;
      if (tokens[0] === 'aus') tokens = tokens.slice(1);
      tokens = tokens.map((token) => {
        if (token !== '$last' && !token.endsWith('=$last')) return token;
        if (!last) throw new Error('$last has no preceding created id.');
        return token === '$last' ? last : token.slice(0, -5) + last;
      });
      const parsed = parseCliArgs(tokens);
      const [noun, verb, ...positionals] = parsed._;
      const key = `${noun}:${verb}`;
      // Note and instrument edits use shared operations; non-operation endpoints are refused below.
      if (noun !== 'note' && noun !== 'instrument' && !SUPPORTED.has(key)) throw new Error(`Unsupported command; supported: note/instrument operations, ${[...SUPPORTED].map((s) => s.replace(':', ' ')).join(', ')}.`);
      for (const flag of ['project', 'expect-rev', 'dry-run', 'json', 'note', 'help']) {
        if (flag in parsed.flags) throw new Error(`Use --${flag} on aus batch, not on a line.`);
      }
      const def = registry.get(noun)?.verbs?.[verb];
      if (!def) throw new Error(`Unknown command "${noun} ${verb}".`);
      validateFlags(parsed.flags, noun, verb, def);
      const start = ops.length;
      const buildApi = {
        ...api,
        batch: true, batchStart: start,
        get: async (rel) => rel === docPath ? doc : api.get(rel),
        post: () => { throw new Error('Command requires a non-atomic endpoint.'); },
        postBytes: () => { throw new Error('Command requires a non-atomic endpoint.'); },
        del: () => { throw new Error('Command requires a non-atomic endpoint.'); },
        print: () => {},
        ops: async (newOps) => {
          for (const op of newOps) { ops.push(op); opLines.push(line); }
          const placeholder = `+${start}`;
          return { revision: doc.revision, applied: newOps.length, dryRun: true, newIds: { '+0': placeholder }, diff: { added: [placeholder], updated: [], removed: [] } };
        },
      };
      if (key === 'instrument:apply') {
        if (positionals.length !== 1 || positionals[0] === '-') throw new Error('Use instrument apply <file> in a batch.');
        const text = await fs.readFile(path.resolve(api.cwd, positionals[0]), 'utf8');
        ops.push({ op: 'instrument.patch', text });
        opLines.push(line);
      } else {
        await def.run({ _: positionals, flags: parsed.flags }, buildApi);
      }
      if (ops.length === start) throw new Error('Command did not produce an operation.');
      if (CREATES.has(key)) last = `+${start}`;
      summaries.push(`line ${line}: ${noun} ${verb}`);
    } catch (err) {
      const earlier = await firstFailure();
      if (earlier) api.fail(`line ${earlier.line}: ${earlier.error.message}`, 1);
      api.fail(`line ${line}: ${err.message}`, 2);
    }
  }
  try {
    const result = await api.ops(ops, { dryRun: Boolean(args.flags['dry-run']), expectedRevision: doc.revision });
    const pitchOps = ops.filter(op => (op.op === 'note.add' || op.op === 'note.set' || op.op === 'note.replace') && (typeof op.pitchExpression === 'string' || op.notes?.some(note => typeof note.pitchExpression === 'string')));
    let warning = false;
    if (pitchOps.length) {
      let current = doc;
      if (!result.dryRun) { try { current = await api.get(docPath); } catch { /* The edit already committed; do not report a failure. */ } }
      warning = pitchOps.some(op => {
        const patternId = op.patternId ?? current.patterns?.find(pattern => pattern.notes?.some(note => note.id === op.id))?.id;
        return patternId && !patternId.startsWith('+') && patternUsesWam(current, patternId);
      });
      if (!warning && pitchOps.some(op => op.patternId?.startsWith('+'))) warning = hasWamPitchExpressions(current) || (result.dryRun && ops.some(op => op.op === 'instrument.add' && op.engine === 'wam'));
      if (!warning && result.dryRun && pitchOps.some(op => op.patternId && !doc.patterns?.some(pattern => pattern.id === op.patternId))) {
        warning = (doc.instruments ?? []).some(instrument => instrument.engine === 'wam') || ops.some(op => op.op === 'instrument.add' && op.engine === 'wam');
      }
      if (warning) api.stderr?.write(`warning: ${WAM_PITCH_WARNING}\n`);
    }
    api.print(warning ? { ...result, warnings: [WAM_PITCH_WARNING] } : result, () => [...summaries, `${result.dryRun ? 'dry-run ' : ''}rev ${result.revision}`].join('\n'));
  } catch (err) {
    if (err?.body?.error === 'op_invalid') {
      const failure = await firstFailure(err);
      if (failure) api.fail(`line ${failure.line}: ${failure.error.message}`, 1);
    }
    throw err;
  }
}
