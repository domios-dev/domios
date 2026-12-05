import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILT_IN_ENGINES } from '../src/domains/synth/core/registry';
import { AUTO_CURVES, AUTO_PARAMS, DRIVE_MODES } from '../src/domains/arrange/core/units';
import arrange from '../src/domains/arrange/cli.mjs';
import render from '../src/domains/render/cli.mjs';
import { formatPluginParameter } from '../src/domains/plugin/cli.mjs';
import { schemaControls } from './capability-controls';
import { EXPRESSION_VARIABLES, EXPRESSION_CONSTANTS, EXPRESSION_FUNCTION_ARITIES } from '../src/domains/synth/core/expression';
import registry from '../src/domains/plugin/registry.json';
import { curatedPluginDescriptor } from '../src/domains/plugin/registry';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const library = path.join(root, 'library');
const json = (v: unknown) => JSON.stringify(v) ?? '—';
const cell = (v: unknown) => String(v ?? '—').replaceAll('|', '\\|').replaceAll('\n', ' ');

export function nativeBindings(engine: (typeof BUILT_IN_ENGINES)[number], param: string): string[] {
  const graph = engine.graph as { nodes: Array<{ type: string; params?: Record<string, unknown> }> };
  const bindings: string[] = [];
  function visit(value: unknown, where: string): void {
    if (value === param) bindings.push(where);
    else if (Array.isArray(value)) value.forEach((v, i) => visit(v, `${where}[${i}]`));
    else if (value && typeof value === 'object') for (const [key, v] of Object.entries(value)) visit(v, `${where}.${key}`);
  }
  for (const node of graph.nodes) visit(node.params, node.type);
  if (!bindings.length) for (const file of ['graph.ts', 'voice-allocator.ts']) {
    const source = fs.readFileSync(path.join(root, 'src/domains/synth/core', file), 'utf8');
    const quoted = source.includes(`'${param}'`) || source.includes(`"${param}"`);
    const direct = /^[a-zA-Z_$][\w$]*$/.test(param) && source.includes(`params?.${param}`);
    if (quoted || direct) bindings.push(`${file} parameter read`);
  }
  return bindings;
}

/** Deterministic catalog of checked-in definitions. Workspace-installed plugins are project data. */
export function generateCapabilityDocuments(): Record<string, string> {
  const docs: Record<string, string> = {};
  const lines: string[] = [];
  function flush(id: string, title: string, tags: string[]): void {
    docs[id] = ['---', `id: ${id}`, `title: ${JSON.stringify(title)}`, `tags: ${JSON.stringify(tags)}`, '---', '', `# ${title}`, '', ...lines, ''].join('\n');
    lines.length = 0;
  }
  for (const engine of BUILT_IN_ENGINES) {
    lines.push(`### ${engine.title} (${engine.kind})`, '', '| Reference | Type / range | Unit | Default | DSP graph bindings | Description |', '| --- | --- | --- | --- | --- | --- |');
    for (const param of engine.params) {
      const bindings = nativeBindings(engine, param.path);
      const range = param.values ? param.values.join(', ') : param.min !== undefined || param.max !== undefined ? `${param.min ?? '…'}..${param.max ?? '…'}` : param.type;
      lines.push(`| \`native:${engine.kind}.${cell(param.path)}\` | ${cell(range)} | ${cell(param.unit)} | \`${cell(json(param.default))}\` | ${cell(bindings.join(', ') || 'no binding found')} | ${cell(param.doc)} |`);
    }
    flush(`capabilities-${engine.kind}`, `${engine.title} engine controls`, ['capabilities', engine.kind, 'patch']);
  }
  lines.push('## Lane and mix controls', '', 'Lane inserts process the instrument/audio signal before the channel strip. The strip runs HPF → EQ → drive → chorus → filter → compressor, followed by ducking, pre-fader sends, and gain/pan.', '', `- \`${arrange.nouns.lane.verbs.set.usage}\``, `- Drive modes: ${DRIVE_MODES.map(x => `\`${x}\``).join(', ')}.`, `- \`${render.nouns.mix.verbs.master.usage}\``, `- \`${render.nouns.mix.verbs.bus.usage}\``, '', 'Fields below are generated from the persisted lane and master schemas, bus operation schema, and lane gain validator. Use `knob: <reference>` in notes; automation column gives the actual `auto set` parameter.', '', '| Reference | Range / values | Unit | Automation target |', '| --- | --- | --- | --- |');
  for (const control of schemaControls().filter(c => c.ref.startsWith('lane.'))) lines.push(`| \`${control.ref}\` | ${cell(control.range)} | ${control.unit} | ${control.automation} |`);
  flush('capabilities-lane', 'Lane chain controls', ['capabilities', 'lane', 'filter', 'cutoff']);
  lines.push('Master path: gain → EQ → punch → multiband → glue/parallel → pump → tape → width → clip → target/limiter. Crossovers must be ordered and the high crossover below Nyquist. Pump sources are `1/4` or an existing lane.', '', '| Reference | Range / values | Unit | Automation target |', '| --- | --- | --- | --- |');
  for (const control of schemaControls().filter(c => !c.ref.startsWith('lane.'))) lines.push(`| \`${control.ref}\` | ${cell(control.range)} | ${control.unit} | ${control.automation} |`);
  flush('capabilities-master', 'Master and bus controls', ['capabilities', 'master', 'bus', 'reverb', 'delay']);
  lines.push(`Curve kinds: ${AUTO_CURVES.map(x => `\`${x}\``).join(', ')}.`, `Targets: ${AUTO_PARAMS.map(x => `\`${x}\``).join(', ')}.`, 'Insert parameters use the `lane.ins<slot>.<parameter>` form.', '', 'The incoming breakpoint selects interpolation: `lin` is linear, `step` holds the prior value, and `exp` is geometric for positive endpoints; otherwise it is a monotonic exponential easing.', '', '## Expressions', '', `Variables: ${EXPRESSION_VARIABLES.map(x => `\`${x}\``).join(', ')}.`, `Constants: ${Object.keys(EXPRESSION_CONSTANTS).map(x => `\`${x}\``).join(', ')}.`, `Functions (name/argument count): ${Object.entries(EXPRESSION_FUNCTION_ARITIES).map(([name, arity]) => `\`${name}/${arity}\``).join(', ')}.`, '', 'Arithmetic supports `+`, `-`, `*`, `/`, `^` and parentheses. Non-finite results evaluate to zero. Lane/master `beat` and its alias `x` are zero-based project beats; `t` is project seconds, `bar = beat / beatsPerBar` is zero-based and fractional, and `phase` advances from 0 to 1 across the segment. An expression produces the parameter value directly, rather than interpolating its endpoint values. `--expression` applies to the final segment and requires at least two breakpoints. Before the first point, the first value holds; at an expression endpoint, its value at phase 1 becomes the start of the next segment; after the final expression endpoint, that value holds.', '', '```sh', "aus auto set lane1 pitch 1:1=0 2:1=0 --expression '12*phase'", 'aus look curves --bars 1..5 --lanes lane1 --out curves.png', '```', '', 'Lane `pitch` is a semitone offset. `look curves` renders a PNG with the per-voice sampler used by offline rendering.', '', '## Per-note pitch', '', '```sh', "aus note add pat1 \"C4@1:1/1b\" --pitch-expression '7*smoothstep(0.5,0.8,phase)'", '```', '', 'The expression is a semitone offset for that note; it adds to lane pitch automation and the combined offset is clamped to −96..96 semitones. For a note expression, `beat`/`x`, `bar` and `t` are note-local and `phase` runs over the note duration. Use independent expressions on chord notes. `aus note set` accepts `--pitch-expression` or `--clear-pitch-expression`; note operations and arrangement text preserve expressions. WAM note pitch expressions issue a warning and render at fixed pitch.');
  flush('capabilities-automation', 'Automation and curves', ['capabilities', 'automation', 'filter', 'cutoff', 'curve']);
  const plugins = path.join(library, 'plugins');
  for (const name of fs.readdirSync(plugins).sort()) {
    const manifestPath = path.join(plugins, name, 'plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    lines.push(`### ${manifest.id} (${manifest.kind})`, '');
    for (const p of manifest.parameters) lines.push(`- \`wam:${cell(manifest.id)}.${cell(p.id)}\`: ${cell(formatPluginParameter(p))}`);
    lines.push('');
  }
  for (const item of registry) {
    const manifest = curatedPluginDescriptor(item.name).descriptor;
    lines.push(`### ${manifest.id} (${manifest.kind})`, '');
    for (const p of manifest.parameters) lines.push(`- \`wam:${cell(manifest.id)}.${cell(p.id)}\`: ${cell(formatPluginParameter(p))}`);
    lines.push('');
  }
  lines.push('Installed plugin manifests belong to the current workspace; inspect them with `aus plugin ls --params` or `aus plugin info <id>`. `aus instrument new` and `aus instrument update` accept numeric `--param id=value` overrides; `instrument.set` supports parameter and state patches. WAM note pitch expressions issue a warning and render at fixed pitch.');
  flush('capabilities-wam', 'WAM plugin controls', ['capabilities', 'wam', 'plugin']);
  lines.push('- Energy arc: place breakpoints on `knob: master.gain` and `knob: master.pump.depth`, then listen for a natural transition.', '- Filter build: use an `exp` breakpoint curve on `knob: lane.filter.cutoff`; positive endpoints interpolate geometrically.', '- Groove: shift individual note start positions by fractions of a beat and use velocity accents (0..1). Compare against the grid at the actual tempo and preserve deliberate kick and bass alignment.', '- Glide: use a per-note `--pitch-expression` on one held native-instrument note, for example `7*smoothstep(0.5,0.8,phase)` for a seven-semitone rise. Give chord notes independent expressions for separate glide destinations. Project rendering bypasses the live voice allocator, so overlapping legato notes do not produce this glide. WAM notes with pitch expressions render at fixed pitch with a warning.');
  flush('capabilities-cookbook', 'Maths to knob cookbook', ['capabilities', 'maths', 'groove', 'glide', 'filter', 'curve']);
  lines.push('`aus master analyze` measures sections; `aus listen` reports loudness, peak, bands, clipping and masking; `aus look` shows arrangement, pattern, mix or sample visualizations; `aus plugin probe` reports waveform, spectrogram, peak, pitch, crest and an oversampled-reference residual aliasing proxy.', '', '- LUFS: integrated K-weighted gated loudness. EBU R 128 recommends −23 LUFS for broadcast programme loudness, not a universal music target ([EBU R 128](https://tech.ebu.ch/publications/r128/)).', '- Short-max: maximum ungated three-second K-weighted loudness sampled every 100 ms; unavailable for sections shorter than three seconds. Compare sections rather than treating a fixed number as healthy.', '- PLR: sample peak dBFS minus integrated LUFS. Crest: sample peak minus RMS level in dB. Higher values indicate greater peak-to-average contrast; there is no universal healthy value.', '- Low-corr: left/right correlation after a 150 Hz low-pass, −1 to +1; negative values suggest low-frequency cancellation in mono.', '- Pump: mean fractional attenuation on qualifying key-hit samples, when telemetry exists. GR-avg/max: average and maximum limiter gain reduction in dB; large sustained reduction may flatten transients. Judge by listening and context.', '- Centroid: power-weighted spectral centre of mass in Hz; rolloff85: frequency below which 85% of spectral power lies; flatness: geometric-to-arithmetic spectral power ratio, near 0 tonal and near 1 noise-like. Desired values depend on the material.', '- Masking: a heuristic, not a perceptual proof: active stems with dominant octave bands within 3 dB of one another are flagged. Audition the overlap before changing arrangement, timing or EQ.');
  flush('capabilities-analysis', 'Analysis metrics', ['capabilities', 'analysis', 'loudness', 'masking']);
  lines.push('Generated index: open only the relevant document with `aus essence show knowledge:<id>`. Run `pnpm capabilities:generate` after source changes.', '', '- Composition guidance before composing: `great-track-playbook`.', ...BUILT_IN_ENGINES.map(engine => `- ${engine.title} patch ranges and DSP: \`capabilities-${engine.kind}\`.`), '- Lane chain and filter cutoff: `capabilities-lane`.', '- Master and reverb/delay buses: `capabilities-master`.', '- Automation targets and curve kinds: `capabilities-automation`.', '- Bundled and installed WAM parameters: `capabilities-wam`.', '- Listening and analysis metrics: `capabilities-analysis`.', '- Groove, filter builds and glide recipes: `capabilities-cookbook`.', '', 'Prefix control references in notes with `knob:`.');
  flush('capabilities', 'Audio Studio capability index', ['capabilities', 'filter', 'cutoff', 'curve', 'automation']);
  return docs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [id, body] of Object.entries(generateCapabilityDocuments())) fs.writeFileSync(path.join(library, 'knowledge', `${id}.md`), body);
}
