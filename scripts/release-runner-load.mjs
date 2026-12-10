#!/usr/bin/env node
// Caller: scripts check-release-runners.sh, release-train.mjs; scripts release-runner-load.test.mjs; skill github-release
// Data: scripts/release-runner-preferences.json
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourceRepository } from './source-repository.mjs';

export const RUNNER_DEFAULTS = {
  CI_LINUX_LIGHT_RUNNER: 'ubuntu-24.04',
  CI_LINUX_ARM64_RUNNER: 'ubuntu-24.04-arm',
  CI_WINDOWS_RUNNER: 'windows-2025',
  CI_WINDOWS_ARM64_RUNNER: 'windows-11-arm',
  CI_MACOS_RUST_RUNNER: 'macos-15',
  CI_MACOS_EMBEDDINGS_RUNNER: 'macos-15',
  CI_LINUX_RUST_FULL_RUNNER: 'ubuntu-24.04',
  CI_RELEASE_EVIDENCE_RUNNER: 'ubuntu-24.04',
  RELEASE_MACOS_ARM64_RUNNER: 'macos-15',
  RELEASE_MACOS_X64_RUNNER: 'macos-15-intel',
  RELEASE_LINUX_X64_RUNNER: 'ubuntu-24.04',
  RELEASE_WINDOWS_X64_RUNNER: 'windows-2025',
  RELEASE_WINDOWS_ARM64_COMPILE_RUNNER: 'windows-2025',
};
const HOSTED_IMAGE = /^(ubuntu-|macos-|windows-)[A-Za-z0-9.-]+$/;

// The self-hosted labels each release selector returns to whenever its runner can take the job, even after a
// release routed the variable to its hosted image.
export const PREFERRED_SELF_HOSTED = JSON.parse(readFileSync(new URL('./release-runner-preferences.json', import.meta.url), 'utf8'));

function selfHostedLabels(key, value) {
  if (!Array.isArray(value) || value.length < 2 || !value.includes('self-hosted') ||
    !value.every(label => typeof label === 'string' && label.length)) {
    throw new Error(`Invalid ${key}: use a hosted image as a JSON string or a self-hosted label array`);
  }
  return value;
}

// Private arrays select self-hosted labels; a hosted image is a JSON string. Empty variables use hosted defaults.
export function parseSelectors(variables, preferences = PREFERRED_SELF_HOSTED) {
  return Object.entries(RUNNER_DEFAULTS).map(([key, fallback]) => {
    const raw = variables[key];
    const value = !raw || key === 'CI_LINUX_RUST_FULL_RUNNER' && raw === 'hosted' ? fallback : JSON.parse(raw);
    const hosted = typeof value === 'string' && HOSTED_IMAGE.test(value);
    if (!hosted) selfHostedLabels(key, value);
    const preferred = preferences[key] ? selfHostedLabels(`preferred ${key}`, preferences[key]) : null;
    return { key, value, hosted, fallback, preferred };
  });
}

export function runnerHost(runner) {
  return runner.labels.map(label => /^host-(.+)$/i.exec(label.name)?.[1]).find(Boolean)?.toLowerCase() ?? null;
}

const GIB = 1024 ** 3;
export const LOAD_LIMITS = { minFreeGiB: Number(process.env.RELEASE_RUNNER_MIN_FREE_GIB || 12), maxLoadPerCpu: 0.8 };

// Foreign heavy processes (resident model servers, local builds) show as missing free RAM or a saturated CPU.
export function foreignLoad(sample, limits = LOAD_LIMITS) {
  if (!sample?.reachable) return [`load unverifiable (${sample?.error ?? 'host not sampled'})`];
  const loads = [];
  const freeGiB = sample.free / GIB;
  if (!(freeGiB >= limits.minFreeGiB)) {
    loads.push(`memory pressure: ${freeGiB.toFixed(1)} of ${(sample.total / GIB).toFixed(1)} GiB free, need ${limits.minFreeGiB}`);
  }
  const perCpu = sample.load?.[0] / sample.cpus;
  if (perCpu > limits.maxLoadPerCpu) loads.push(`cpu pressure: load ${sample.load[0].toFixed(1)} on ${sample.cpus} cpus`);
  return loads;
}

// Before a release starts, a busy runner is running a foreign job. A selector uses its self-hosted labels when
// one matching runner is online and idle and its host is either sampled without foreign heavy load or online but
// unsampled by this caller (load unverified); an offline, busy, loaded or unreachable host routes hosted.
// `write` marks a variable whose current value differs from that route.
export function assessRunnerLoad({ selectors, runners, samples }) {
  return selectors.map(selector => {
    const routed = row => ({ ...selector, ...row, write: JSON.stringify(row.route) !== JSON.stringify(selector.value) });
    const labels = selector.preferred ?? (selector.hosted ? null : selector.value);
    if (!labels) return routed({ status: 'hosted', route: selector.value, reasons: [] });
    const matching = runners.filter(runner => labels.every(label =>
      runner.labels.some(actual => actual.name.toLowerCase() === label.toLowerCase())));
    const online = matching.filter(runner => runner.status === 'online');
    if (!online.length) {
      return routed({ status: 'offline', route: selector.fallback, reasons: [`no online runner matches ${JSON.stringify(labels)}`] });
    }
    const reasons = [];
    const unverified = [];
    const healthy = online.filter(runner => {
      const host = runnerHost(runner);
      const sample = host ? samples[host] : null;
      if (!runner.busy && sample?.unsampled) {
        unverified.push(`${runner.name}: load unverified (${sample.error})`);
        return false;
      }
      const loads = [...(runner.busy ? ['busy with a foreign job'] : []),
        ...(host ? foreignLoad(sample) : ['no host-<machine> label to sample'])];
      reasons.push(...loads.map(load => `${runner.name}: ${load}`));
      return !loads.length;
    });
    if (healthy.length) return routed({ status: 'ok', route: labels, runners: healthy.map(runner => runner.name), reasons: [] });
    if (unverified.length) return routed({ status: 'unverified', route: labels, runners: unverified.map(row => row.split(':')[0]), reasons: unverified });
    return routed({ status: 'loaded', route: selector.fallback, reasons });
  });
}

function commandJson(command, args) {
  return JSON.parse(execFileSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'] }));
}
const ghJson = args => commandJson('gh', args);

export function localSample() {
  return { reachable: true, free: os.freemem(), total: os.totalmem(), load: os.loadavg(), cpus: os.cpus().length, platform: process.platform };
}

const PROBE = 'node -e "const o=require(\'os\');console.log(JSON.stringify({free:o.freemem(),total:o.totalmem(),' +
  'load:o.loadavg(),cpus:o.cpus().length,platform:process.platform}))"';

export function parseProbeOutput(output) {
  const line = String(output).split(/\r?\n/).map(row => row.trim()).reverse().find(row => row.startsWith('{"free":'));
  if (!line) throw new Error('probe printed no sample');
  const sample = JSON.parse(line);
  if (![sample.free, sample.total, sample.cpus].every(Number.isFinite) || !Array.isArray(sample.load)) throw new Error('malformed probe sample');
  return { reachable: true, ...sample };
}

// Runner hosts are mesh peers named like their host-<machine> label. A remote probe tab needs an owner
// credential; an online peer this caller cannot probe is `unsampled` (load unverified), while a peer missing
// from the mesh is unreachable.
export function sampleHost(host, { remote = true } = {}) {
  let tab;
  let peer;
  try {
    const mesh = commandJson('domios', ['mesh', 'status', '--json']).result.account_mesh;
    peer = mesh.pairs.find(row => row.name.toLowerCase() === host);
    const local = commandJson('domios', ['mesh', 'peers', '--json']).result.installations
      .find(row => row.installation_id === mesh.local_installation_id);
    if (local?.name.toLowerCase() === host) return localSample();
    if (!peer?.online) return { reachable: false, error: `mesh peer ${host} is not online` };
    if (!remote) return { reachable: false, unsampled: true, error: 'remote probe tab not opened in a dry run' };
    tab = commandJson('domios', ['tab', 'new', '--mesh', peer.name, '--purpose', 'qa', '--no-team', '--eager', '--json',
      '--description', 'release-train: one-shot runner load probe']).result.tab_id;
    const run = commandJson('domios', ['tab', 'exec', PROBE, '--mesh', peer.name, '--tab', tab, '--timeout', '30000', '--json']).result;
    return parseProbeOutput(run.output);
  } catch (error) {
    return { reachable: false, unsampled: peer?.online === true, error: (error.stderr?.toString() || error.message).split('\n').find(Boolean) };
  } finally {
    if (tab) execFileSync('domios', ['tab', 'close', '--tab', tab, '--mesh', peer.name], { stdio: 'ignore', windowsHide: true });
  }
}

export function readRunnerLoad({ repo = sourceRepository(), sample = sampleHost } = {}) {
  const api = endpoint => ghJson(['api', endpoint, '--paginate', '--slurp']);
  const variables = Object.fromEntries(api(`repos/${repo}/actions/variables`)
    .flatMap(page => page.variables).map(row => [row.name, row.value]));
  const selectors = parseSelectors(variables);
  const runners = selectors.some(row => !row.hosted || row.preferred)
    ? [...api(`repos/${repo}/actions/runners`), ...api(`orgs/${repo.split('/')[0]}/actions/runners`)].flatMap(page => page.runners)
    : [];
  const hosts = [...new Set(runners.map(runnerHost).filter(Boolean))];
  const samples = Object.fromEntries(hosts.map(host => [host, sample(host)]));
  return assessRunnerLoad({ selectors, runners, samples });
}

export function describeRunnerLoad(rows) {
  return rows.map(row => {
    if (row.status === 'hosted') return `hosted   ${row.key}: ${row.value} (verify availability through Actions)`;
    const write = row.write ? ' (variable write)' : '';
    if (row.status === 'ok') return `online   ${row.key}: ${row.runners.join(', ')} -> self-hosted${write}`;
    if (row.status === 'unverified') return `UNVERIFIED ${row.key}: ${row.reasons.join('; ')} -> keep self-hosted${write}`;
    return `${row.status.toUpperCase().padEnd(8)} ${row.key}: ${row.reasons.join('; ')} -> route hosted ${row.fallback}${write}`;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rows = readRunnerLoad();
  if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 2));
  else for (const line of describeRunnerLoad(rows)) console.log(line);
  if (rows.some(row => row.status === 'offline' || row.status === 'loaded')) process.exitCode = 1;
}
