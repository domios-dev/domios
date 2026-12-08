import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MiniSearch from 'minisearch';
import { assertEssence } from './schema.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../library');

// Both kinds use one index; documents retain their kind so IDs can be resolved explicitly.
export function loadEntries(base = root) {
  const entries = [];
  const knowledge = path.join(base, 'knowledge');
  function knowledgeFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return knowledgeFiles(file);
      return entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md' ? [file] : [];
    });
  }
  if (fs.existsSync(knowledge)) for (const file of knowledgeFiles(knowledge)) {
    const text = fs.readFileSync(file, 'utf8');
    const match = /^---\r?\nid: ([a-z0-9-]+)\r?\ntitle: (.+)\r?\ntags: (.+)\r?\n---\r?\n/.exec(text);
    if (!match) throw new Error(`Invalid knowledge front matter: ${file}`);
    const [, id, title, tags] = match;
    entries.push({ key: `knowledge:${id}`, id, kind: 'knowledge', name: JSON.parse(title), tags: JSON.parse(tags), text });
  }
  const essences = path.join(base, 'essences');
  if (fs.existsSync(essences)) for (const file of fs.readdirSync(essences).filter(f => f.endsWith('.json')).sort()) {
    const entry = assertEssence(JSON.parse(fs.readFileSync(path.join(essences, file), 'utf8')), file);
    if (file !== `${entry.id}.json`) throw new Error(`Essence filename must match its id: ${file}`);
    entries.push({ ...entry, key: `essence:${entry.id}`, kind: 'essence', text: JSON.stringify(entry) });
  }
  return entries;
}

export function searchEntries(query, tags = [], base = root) {
  const entries = loadEntries(base);
  const index = new MiniSearch({ idField: 'key', fields: ['name', 'tags', 'text'], storeFields: ['id', 'kind', 'name', 'tags'], searchOptions: { prefix: true, combineWith: 'OR', boost: { name: 3, tags: 2 } } });
  index.addAll(entries);
  const matches = query.trim() ? index.search(query) : entries;
  return matches.filter(entry => tags.every(tag => entry.tags.some(t => t.toLowerCase() === tag.toLowerCase())));
}

function midiName(note) { return ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'][note % 12] + (Math.floor(note / 12) - 1); }

function requireEssence(id, api) {
  const entry = loadEntries().find(e => e.kind === 'essence' && (e.id === id || e.key === id));
  if (!entry) api.fail(`Unknown essence "${id ?? ''}".`, 1);
  return entry;
}

const nouns = { essence: {
  summary: 'Search synth knowledge and essence recipes',
  verbs: {
    search: {
      summary: 'Search knowledge and synth essences',
      usage: 'aus essence search "<words>" [--tag <tag>] [--json]',
      examples: ['aus essence search "deep braam"', 'aus essence search bass --tag drive'],
      async run(args, api) {
        const query = args._.join(' ');
        if (!query) api.fail('Usage: aus essence search "<words>" [--tag <tag>]', 2);
        const tags = args.flags.tag === undefined ? [] : [args.flags.tag].flat().map(String);
        const matches = searchEntries(query, tags);
        api.print(matches, () => matches.length ? matches.map(e => `${e.kind}:${e.id}  ${e.name}  [${e.tags.join(', ')}]`).join('\n') : 'No matches.');
      },
    },
    apply: {
      summary: 'Apply an essence to an existing or new instrument lane',
      usage: 'aus essence apply <id> (--lane <id> | --new-lane "<name>") [--with-score] [--at <bar:beat>] [--dry-run] [--json]',
      examples: ['aus essence apply reese-bass --new-lane "Bass"'],
      async run(args, api) {
        const entry = requireEssence(args._[0], api);
        const lane = args.flags.lane, newLane = args.flags['new-lane'];
        if ((typeof lane !== 'string') === (typeof newLane !== 'string') || !(lane || newLane)) api.fail('Provide exactly one of --lane or --new-lane.', 2);
        const recipe = entry.recipe;
        if (args.flags['with-score'] && (!recipe.composition || typeof newLane !== 'string')) api.fail('--with-score requires a composition essence and --new-lane.', 2);
        if (args.flags.at !== undefined && !args.flags['with-score']) api.fail('--at requires --with-score.', 2);
        if (recipe.type === 'effect') {
          if (typeof lane !== 'string') api.fail('Effect essences require an existing --lane.', 2);
          const result = await api.ops([{ op: 'lane.set', id: lane, ...recipe.lane }, { op: 'bus.set', ...recipe.bus }]);
          const changes = { lane: { id: lane, ...recipe.lane }, buses: recipe.bus };
          api.print({ ...result, changes, undo: 'aus undo' }, () => `${result.dryRun ? 'dry-run ' : ''}applied ${entry.id} at rev ${result.revision}; lane ${lane}: ${JSON.stringify(recipe.lane)}; shared buses: ${JSON.stringify(recipe.bus)}; undo: aus undo`);
          return;
        }
        if (recipe.type === 'sampler') {
          const slug = api.requireProject();
          const asset = await api.get(`essences/${encodeURIComponent(entry.id)}/asset`);
          const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
          let sample = doc.samples.find(s => s.sha256 === asset.sha256), revisionAfterImport;
          if (!sample) {
            if (api.batch || args.flags['dry-run']) api.fail('Import the sample first with aus sample add for batch or dry-run apply.', 1);
            const requested = args.flags['expect-rev'];
            if (requested !== undefined && (!Number.isInteger(Number(requested)) || Number(requested) < 0)) api.fail('Flag --expect-rev must be a non-negative integer.', 2);
            if (requested !== undefined && Number(requested) !== doc.revision) api.fail(`Revision conflict: expected ${requested}, project is at ${doc.revision}.`, 1);
            const imported = await api.post(`projects/${encodeURIComponent(slug)}/samples`, { path: asset.path, name: entry.name, actor: api.actor, expectedRevision: doc.revision, expectedSha256: asset.sha256 });
            sample = imported.sample;
            revisionAfterImport = imported.revision;
          }
          const slices = recipe.slices ?? [];
          const offset = api.batchStart ?? 0;
          const sliceOps = slices.map((s, i) => ({ op: 'slice.add', sampleId: sample.id, name: `${entry.name} ${i + 1}`, startSec: s.startSec, endSec: s.endSec }));
          const map = Object.fromEntries(slices.map((s, i) => [midiName(recipe.root + i), { slice: `+${offset + i}` }]));
          const instrument = { op: 'instrument.add', name: entry.name, engine: 'sampler', params: { ...recipe.patch, sample: sample.id, 'sample.root': recipe.root, ...(slices.length ? { map } : {}) } };
          const instrumentRef = `+${offset + slices.length}`;
          const laneOp = typeof lane === 'string' ? { op: 'lane.set', id: lane, instrumentId: instrumentRef } : { op: 'lane.add', name: newLane, kind: 'instrument', instrumentId: instrumentRef };
          const result = await api.ops([...sliceOps, instrument, laneOp], revisionAfterImport === undefined ? {} : { revisionAfterImport });
          api.print(result, () => `${result.dryRun ? 'dry-run ' : ''}applied ${entry.id} at rev ${result.revision}`);
          return;
        }
        let plugin;
        if (entry.recipe.type === 'wam') {
          if (api.batch || args.flags['dry-run']) {
            let installed;
            try { installed = await api.get(`plugins/${encodeURIComponent(entry.recipe.plugin)}`); }
            catch { api.fail('Install the bundled plugin with an audition before batch or dry-run apply.', 1); }
            const matches = installed.plugins.filter(p => p.descriptor.kind === 'instrument');
            if (matches.length !== 1) api.fail('Select a workspace with exactly one installed version of the bundled plugin.', 1);
            plugin = matches[0].pin;
          } else plugin = (await api.post(`plugins-bundled/${encodeURIComponent(entry.recipe.plugin)}/install`, {})).pin;
        }
        const instrument = { op: 'instrument.add', name: entry.name, engine: recipe.type === 'native' ? recipe.engine : 'wam', params: recipe.type === 'native' ? recipe.patch : recipe.state, ...(plugin ? { plugin } : {}) };
        const instrumentRef = `+${api.batchStart ?? 0}`;
        const laneOp = typeof lane === 'string'
          ? { op: 'lane.set', id: lane, instrumentId: instrumentRef, ...(recipe.lane ?? {}) }
          : { op: 'lane.add', name: newLane, kind: 'instrument', instrumentId: instrumentRef, ...(recipe.lane ?? {}) };
        const ops = [instrument, laneOp];
        if (args.flags['with-score']) {
          const slug = api.requireProject();
          const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
          if (args.flags.at !== undefined && typeof args.flags.at !== 'string') api.fail('--at requires a bar:beat position.', 2);
          const position = typeof args.flags.at === 'string' ? args.flags.at : '1:1';
          const match = /^(\d+):(\d+(?:\.\d+)?)$/.exec(position);
          const beatsPerBar = doc.tempo.sig[0];
          if (!match || Number(match[1]) < 1 || Number(match[2]) < 1 || Number(match[2]) >= beatsPerBar + 1) api.fail('--at must be a valid bar:beat position.', 2);
          const startBeat = (Number(match[1]) - 1) * beatsPerBar + Number(match[2]) - 1;
          const score = recipe.composition, offset = api.batchStart ?? 0;
          const laneRef = `+${offset + 1}`, patternRef = `+${offset + 2}`;
          ops.push({ op: 'pattern.add', name: entry.name, instrumentId: instrumentRef, lengthBeats: score.beats, notes: score.notes });
          ops.push({ op: 'clip.add', laneId: laneRef, startBeat, lengthBeats: score.beats, source: { kind: 'pattern', patternId: patternRef }, loop: false });
          for (const curve of score.automation) ops.push({ op: 'auto.set', target: laneRef, param: curve.param, points: [{ beat: startBeat + curve.startBeat, value: curve.from }, { beat: startBeat + curve.endBeat, value: curve.to, curve: 'expression', expression: curve.expression }] });
        }
        const result = await api.ops(ops);
        api.print(result, () => `${result.dryRun ? 'dry-run ' : ''}applied ${entry.id} at rev ${result.revision}`);
      },
    },
    audition: {
      summary: 'Render a short WAV and measure it with listen metrics',
      usage: 'aus essence audition <id> [--note <pitch>] [--dur <seconds>] [--out <path>] [--json]',
      examples: ['aus essence audition reese-bass --note D2 --dur 1 --out reese.wav'],
      async run(args, api) {
        const entry = requireEssence(args._[0], api);
        const duration = args.flags.dur === undefined ? undefined : Number(args.flags.dur);
        if (duration !== undefined && (!Number.isFinite(duration) || duration < 0.1 || duration > 5)) api.fail('--dur must be 0.1..5 seconds.', 2);
        const result = await api.post(`essences/${encodeURIComponent(entry.id)}/audition`, { ...(args.flags.note ? { note: args.flags.note } : {}), ...(duration !== undefined ? { duration } : {}) });
        const out = typeof args.flags.out === 'string' ? args.flags.out : `${entry.id}-probe.wav`;
        const dest = path.resolve(api.cwd, out);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.tmp`; fs.writeFileSync(tmp, Buffer.from(result.wav, 'base64')); fs.renameSync(tmp, dest);
        const { wav: _wav, ...details } = result;
        api.print({ ...details, out: dest }, () => `wrote ${dest}\npeak=${details.metrics.peakDbfs} dBFS loudness=${details.metrics.loudnessLufs} LUFS clipping=${details.metrics.clipping.clipping} pitch=${details.metrics.pitch?.note ?? 'unvoiced'}`);
      },
    },
    vary: {
      summary: 'Generate deterministic parameter variations within the documented ranges',
      usage: 'aus essence vary <id> [--seed N] [--json]',
      examples: ['aus essence vary reese-bass --seed 7'],
      async run(args, api) {
        const entry = requireEssence(args._[0], api), seed = args.flags.seed === undefined ? 1 : Number(args.flags.seed);
        if (!Number.isSafeInteger(seed)) api.fail('--seed must be an integer.', 2);
        const result = await api.post(`essences/${encodeURIComponent(entry.id)}/vary`, { seed });
        api.print(result, () => JSON.stringify(result, null, 2));
      },
    },
    show: {
      summary: 'Show a knowledge note or essence by ID',
      usage: 'aus essence show <id|kind:id> [--json]',
      examples: ['aus essence show knowledge:braam'],
      async run(args, api) {
        const id = args._[0];
        if (!id) api.fail('Usage: aus essence show <id|kind:id>', 2);
        const matches = loadEntries().filter(e => e.id === id || e.key === id);
        if (matches.length !== 1) api.fail(matches.length ? `Ambiguous ID "${id}"; use kind:id.` : `Unknown ID "${id}".`, 1);
        const entry = matches[0];
        api.print(entry, () => entry.kind === 'knowledge' ? entry.text : JSON.stringify(entry, null, 2));
      },
    },
  },
} };
export default { nouns };
