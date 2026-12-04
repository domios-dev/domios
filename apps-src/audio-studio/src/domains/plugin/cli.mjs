import { warnNondeterministic } from '../../shared/plugin-warning.mjs';
import path from 'node:path';
import { existsSync } from 'node:fs';

export function formatPluginParameter(parameter) {
  return `${parameter.id}: ${parameter.default} [${parameter.min}..${parameter.max}]`;
}

export default { nouns: { plugin: {
  summary: 'Install and inspect single-processor WAM plugins.',
  verbs: {
    add: { summary: 'Install a plugin descriptor.', usage: 'aus plugin add <name|url|path> [--trust] [--json]', async run(args, api) {
      const source = args._[0];
      if (!source || args._.length !== 1) api.fail('Provide one plugin descriptor URL or path.', 2);
      const remote = /^https?:\/\//i.test(source);
      const curated = !remote && !existsSync(path.resolve(api.cwd, source)) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(source);
      const trust = args.flags?.trust === true || args.flags?.trust === 'true';
      if (remote && !trust) api.fail('Uncurated URLs require --trust; Node permissions do not prevent network access or protect against malicious code.', 2);
      if (remote) api.stderr.write('Warning: trust granted; Node permissions do not prevent network access or protect against malicious code.\n');
      const res = await api.post('plugins', { source: remote || curated ? source : path.resolve(api.cwd, source), curated, trust: remote && trust });
      warnNondeterministic(api, res.descriptor);
      api.print(res, () => `Installed ${res.pin.id}@${res.pin.version} sha256=${res.pin.sha256}.`);
    } },
    probe: { summary: 'Render and analyze a plugin or lane.', usage: 'aus plugin probe <id|lane> [--note C2] [--dur 2] [--params id=value,...] [--project <slug>] [--json]', async run(args, api) {
      const target = args._[0]; if (!target || args._.length !== 1) api.fail('Provide a plugin id or lane.', 2);
      const params = {};
      if (typeof args.flags.params === 'string') for (const assignment of args.flags.params.split(',')) {
        const match = /^([^=]+)=([^=]+)$/.exec(assignment);
        if (!match || !Number.isFinite(Number(match[2]))) api.fail('--params expects comma-separated id=value pairs.', 2);
        params[match[1]] = Number(match[2]);
      }
      const duration = args.flags.dur === undefined ? undefined : Number(args.flags.dur);
      if (duration !== undefined && !Number.isFinite(duration)) api.fail('--dur must be a number.', 2);
      const res = await api.post('plugin-probe', { target, project: api.project, note: args.flags.note, duration, params });
      api.print(res, () => `Waveform: ${res.waveform}\nSpectrogram: ${res.spectrogram}\nPeak: ${res.peakDbfs} dBFS; crest: ${res.crestDb} dB; pitch: ${res.pitch.note ?? 'unvoiced'}; aliasing proxy (${res.aliasingEstimate.method}): ${res.aliasingEstimate.ratio}`);
    } },
    search: { summary: 'Search the reviewed plugin registry.', usage: 'aus plugin search <query> [--json]', async run(args, api) {
      const query = args._.join(' ').trim(); if (!query) api.fail('Provide a search query.', 2);
      const res = await api.get(`plugin-registry?q=${encodeURIComponent(query)}`);
      api.print(res, () => res.plugins.length ? res.plugins.map((p) => `${p.name}@${p.version}  ${p.kind}  ${p.license}  ${p.description}`).join('\n') : 'No matching plugins.');
    } },
    new: { summary: 'Create a local MIT plugin project.', usage: 'aus plugin new <name> --kind instrument|effect [--json]', async run(args, api) {
      const name = args._[0], kind = args.flags.kind;
      if (!name || args._.length !== 1 || !['instrument', 'effect'].includes(kind)) api.fail('Provide a name and --kind instrument|effect.', 2);
      const res = await api.post('plugins-dev', { name, kind });
      api.print(res, () => `Created plugin project at ${res.path}.`);
    } },
    build: { summary: 'Validate and install a local plugin project.', usage: 'aus plugin build <name> [--json]', async run(args, api) {
      const name = args._[0]; if (!name || args._.length !== 1) api.fail('Provide one plugin project name.', 2);
      const res = await api.post(`plugins-dev/${encodeURIComponent(name)}/build`, {});
      warnNondeterministic(api, res.descriptor);
      api.print(res, () => `Installed ${res.pin.id}@${res.pin.version} sha256=${res.pin.sha256}.`);
    } },
    ls: { summary: 'List installed plugins.', usage: 'aus plugin ls [--params] [--json]', async run(args, api) {
      const res = await api.get('plugins');
      const includeParams = args.flags?.params === true || args.flags?.params === 'true';
      api.print(res, () => res.plugins.length ? res.plugins.map((p) => `${p.pin.id}@${p.pin.version}  ${p.descriptor.kind}  ${p.descriptor.license}  ${p.pin.sha256}${includeParams ? p.descriptor.parameters.map((v) => `\n  ${formatPluginParameter(v)}`).join('') : ''}`).join('\n') : 'No plugins installed.');
    } },
    info: { summary: 'Inspect installed plugin parameters.', usage: 'aus plugin info <id> [--json]', async run(args, api) {
      const id = args._[0]; if (!id || args._.length !== 1) api.fail('Provide one plugin id.', 2);
      const res = await api.get(`plugins/${encodeURIComponent(id)}`);
      api.print(res, () => res.plugins.map((p) => `${p.pin.id}@${p.pin.version} ${p.descriptor.name} (${p.descriptor.kind}, ${p.descriptor.license})\n${p.descriptor.parameters.map((v) => `  ${formatPluginParameter(v)}`).join('\n')}`).join('\n'));
    } },
    rm: { summary: 'Remove an installed version.', usage: 'aus plugin rm <id> <version> [--json]', async run(args, api) {
      const [id, version] = args._; if (!id || !version || args._.length !== 2) api.fail('Provide a plugin id and version.', 2);
      const res = await api.del(`plugins/${encodeURIComponent(id)}/${encodeURIComponent(version)}`);
      api.print(res, () => `Removed ${id}@${version}.`);
    } },
  },
} } };
