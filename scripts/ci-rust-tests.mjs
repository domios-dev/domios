// Caller: build.sh ci-tests; scripts collect-rust-warnings.test.mjs
import {bashInterpreter} from './bash-interpreter.mjs';
import { verifyReceipts, readReceipts } from './ci-rust-receipts.mjs';
export { verifyReceipts } from './ci-rust-receipts.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { classifyInventory } from './ci-rust-classification.mjs';
import { overlayExclusions } from './ci-rust-archives.mjs';
import { classifyTarget } from './ci-classifier-cache.mjs';
import { FULL_LANES, testTargetDir } from './rust-test-lanes.mjs';
import { renderedCompilerErrors } from './collect-rust-warnings.mjs';
import { parseTimings } from './check-slow-unit-tests.mjs';
import { failureDetector, failureEvent, firstFailure } from './ci-first-failure.mjs';
import { childExit, OUTPUT_DRAIN_MS } from './child-exit.mjs';

// The catalogue's release tier names every package and target, including path dependencies outside the workspace.
const OVERLAY = JSON.parse(fs.readFileSync(new URL('../tests/catalogue.overlay.json', import.meta.url), 'utf8'));
const [WORKSPACE, ALL_CLI] = FULL_LANES;
// Test builds stage the server resources under another name, so they never collide with the server binary.
const TEST_SERVER_RESOURCES = JSON.stringify({ bundle: { resources: { '../target/domios-package/domios-server/': 'test-server-resources' } } });
const INPUT = { lane: 'input', manifest: 'src-tauri/Cargo.toml', targets: ['--no-default-features', '--lib', '-p', 'codeterm-input-macos', '-p', 'codeterm-input-windows'], whole: true };
const EMBEDDINGS = { lane: 'embeddings', manifest: 'src-tauri/Cargo.toml', targets: ['--no-default-features', '--features', 'codeterm-service-core/embeddings,codeterm-mem/embeddings', '-p', 'codeterm-service-core', '-p', 'codeterm-mem', '--lib'] };
// The full suite runs once on one runner; each OS runs only its cfg-gated tests and the native input crates.
export const MODES = { full: [WORKSPACE], platform: [WORKSPACE, ALL_CLI, INPUT], embeddings: [EMBEDDINGS] };
const CI_PLATFORM = { Linux: 'linux', macOS: 'macos', Windows: 'windows' };

// The catalogue overlay's stale and platform-red binary markers apply to CI exactly as to release-rust.
// Only markers whose package the lane builds apply: nextest refuses a binary_id that matches nothing.
export function withOverlayExclusions(scope, overlay, os, lane) {
  const platform = CI_PLATFORM[os];
  if (!platform) throw new Error(`Unknown runner OS ${os}`);
  const packages = new Set(lane.targets.flatMap((arg, index) => (lane.targets[index - 1] === '-p' ? [arg] : [])));
  const exclusions = overlayExclusions(overlay, platform, (m) => packages.has(m.target.binary.split('::')[0]));
  return exclusions ? `(${scope}) & ${exclusions}` : scope;
}
const regexEscape = (value) => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

export function platformFilter(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.package, row.binary]);
    if (!groups.has(key)) groups.set(key, []);
    if (row.platform && !row.ignored) groups.get(key).push(regexEscape(row.name));
  }
  const filters = [...groups].filter(([, names]) => names.length).map(([key, names]) => {
    const [pkg, binary] = JSON.parse(key);
    if (!/^[\w-]+$/.test(pkg) || !/^[\w-]+$/.test(binary)) throw new Error('Unsupported Cargo target name');
    return `(package(=${pkg}) & binary(=${binary}) & test(/^(?:${names.join('|')})$/))`;
  });
  return filters.join(' | ') || 'none()';
}

export function generatedDirectories(messages) {
  const directories = {};
  for (const line of messages.split('\n').filter(Boolean)) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.reason === 'build-script-executed') directories[message.package_id] = message.out_dir;
  }
  return directories;
}

export function compile(lane, { execute = execFileSync, writeError = text => process.stderr.write(text) } = {}) {
  let messages = '';
  try {
    messages = execute('cargo-nextest', ['nextest', 'run', '--no-run', '--manifest-path', lane.manifest, ...lane.targets, '--locked', '--cargo-message-format', 'json'],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    return messages;
  } catch (error) {
    messages = error.stdout?.toString() || '';
    writeError(renderedCompilerErrors(messages));
    throw error;
  } finally {
    if (process.env.RUST_WARNING_LOG) {
      try { fs.appendFileSync(process.env.RUST_WARNING_LOG, messages); } catch { /* Warning capture cannot fail the tests. */ }
    }
  }
}

const LIB_KINDS = ['lib', 'rlib', 'cdylib', 'staticlib'];

// A platform lane compiles only the packages whose sources hold cfg-gated tests; the classifier reads sources without a build.
export function platformLane(lane, packages, hasPlatformTests) {
  const args = lane.targets;
  const wanted = args.filter((arg, index) => args[index - 1] === '-p');
  const named = args.filter((arg, index) => args[index - 1] === '--test');
  const allTargets = args.includes('--all-targets');
  const kept = packages.filter((pkg) => wanted.includes(pkg.name) && pkg.targets.some((target) =>
    (allTargets || LIB_KINDS.some((kind) => target.kind.includes(kind)) || (target.kind.includes('test') && named.includes(target.name)))
    && hasPlatformTests(target.src_path)));
  if (!kept.length) return null;
  const keptNames = new Set(kept.map((pkg) => pkg.name));
  const testTargets = new Set(kept.flatMap((pkg) => pkg.targets.filter((target) => target.kind.includes('test')).map((target) => target.name)));
  const targets = [];
  for (let index = 0; index < args.length; index++) {
    const [flag, value] = [args[index], args[index + 1]];
    if (flag === '-p' || flag === '--test') {
      if (flag === '-p' ? keptNames.has(value) : testTargets.has(value)) targets.push(flag, value);
      index++;
    } else targets.push(flag);
  }
  // Each linked test binary costs most of a platform compile, so shards balance on their count.
  const binaries = (pkg) => pkg.targets.filter((target) => target.kind.some((kind) => LIB_KINDS.includes(kind) || kind === 'bin' || kind === 'test')).length;
  return { ...lane, targets, weights: Object.fromEntries(kept.map((pkg) => [pkg.name, Math.max(1, binaries(pkg))])) };
}

const packagesOf = (targets) => targets.filter((arg, index) => targets[index - 1] === '-p');

// CI_RUST_SHARD=k/n runs the k-th of n slices of the platform lanes on one runner of an OS.
export function parseShard(value) {
  if (!value) return null;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`Invalid CI_RUST_SHARD ${value}`);
  return { index: Number(match[1]), total: Number(match[2]) };
}

// Heaviest package first onto the lightest shard, ties by name: every shard of a run derives the same split.
export function shardUnits(units, total) {
  const loads = Array.from({ length: total }, () => 0);
  const assigned = new Map();
  const ordered = [...units].sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const unit of ordered) {
    const shard = loads.indexOf(Math.min(...loads));
    loads[shard] += unit.weight;
    assigned.set(unit.key, shard + 1);
  }
  return assigned;
}

// Keeps this shard's packages in every lane; a lane left without a package is dropped (null).
export function shardLanes(lanes, { index, total }) {
  const key = (lane, name) => `${lane.lane}:${name}`;
  const units = lanes.filter(Boolean).flatMap((lane) => packagesOf(lane.targets)
    .map((name) => ({ key: key(lane, name), weight: lane.weights?.[name] ?? 1 })));
  const assigned = shardUnits(units, total);
  return lanes.map((lane) => {
    if (!lane) return null;
    const packages = packagesOf(lane.targets);
    const mine = new Set(packages.filter((name) => assigned.get(key(lane, name)) === index));
    if (!mine.size) return null;
    if (mine.size < packages.length && lane.targets.includes('--test')) throw new Error(`${lane.lane}: named --test targets cannot be split across shards`);
    const targets = [];
    for (let at = 0; at < lane.targets.length; at++) {
      if (lane.targets[at] !== '-p') targets.push(lane.targets[at]);
      else if (mine.has(lane.targets[++at])) targets.push('-p', lane.targets[at]);
    }
    return { ...lane, targets };
  });
}

function narrowToPlatformPackages(lane) {
  const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--manifest-path', lane.manifest, '--format-version', '1'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }));
  const stats = { local: 0, store: 0, classified: 0 };
  const started = performance.now();
  // A source that needs its build script's OUT_DIR cannot be read before compiling, so it stays in the lane.
  const hasPlatformTests = (source) => {
    try {
      return classifyTarget(source, undefined, { stats }).some((entry) => entry.platform);
    } catch {
      console.log(`[platform] ${source} needs build output to classify; kept`);
      return true;
    }
  };
  const narrowed = platformLane(lane, metadata.packages, hasPlatformTests);
  console.log(`[platform] ${lane.lane} pre-pass ${((performance.now() - started) / 1000).toFixed(1)} s: ${stats.local} cached here, ${stats.store} from the store, ${stats.classified} classified`);
  return narrowed;
}

function classify(lane, messages, config) {
  const cargoJson = (args) => JSON.parse(execFileSync('cargo', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }));
  const metadata = cargoJson(['metadata', '--locked', '--manifest-path', lane.manifest, '--format-version', '1']);
  const generated = generatedDirectories(messages);
  const inventory = jsonCommand(['nextest', 'list', '--manifest-path', lane.manifest, ...lane.targets, '--locked', '--config-file', config, '--ignore-default-filter', '--message-format', 'json']);
  const sources = {};
  for (const suite of Object.values(inventory['rust-suites'])) {
    const pkg = metadata.packages.find((p) => p.id === suite['package-id']);
    const target = pkg?.targets.find((t) => t.name === suite['binary-name'] && (suite.kind === 'lib' ? t.kind.some((k) => ['lib', 'rlib', 'cdylib', 'staticlib'].includes(k)) : t.kind.includes(suite.kind)));
    if (!target) throw new Error('No source root for ' + suite['binary-id']);
    sources[suite['binary-id']] = classifyTarget(target.src_path, generated[pkg.id]);
  }
  return classifyInventory(inventory, sources);
}
const LISTENER = 'test(/startup::rest_api::tests::/)';
const jsonCommand = (args) => JSON.parse(execFileSync('cargo-nextest', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }));

// Real listener lifecycle fixtures run through evals/rest-api-listeners, outside the unit tier.
export function executionGroups(selected) {
  const units = selected.filter(test => !test.name.includes('startup::rest_api::tests::'));
  return [{ listener: false, selected: units }].filter((group) => group.selected.length > 0);
}

export function candidateFilter(document, selected) {
  if (!Array.isArray(document.entries)) throw new Error('Missing timing candidate entries');
  const allowed = new Set(selected.map((test) => JSON.stringify([test.binary, test.name])));
  const seen = new Set();
  return document.entries.map(({ binary, test }) => {
    if (typeof binary !== 'string' || typeof test !== 'string' ||
        !/^[A-Za-z0-9_:.\/-]+$/.test(binary) || !/^[A-Za-z0-9_:.\/-]+$/.test(test)) throw new Error('Unsafe timing candidate identity');
    const key = JSON.stringify([binary, test]);
    if (!allowed.has(key)) throw new Error(`Timing candidate outside selected subgroup: ${binary} ${test}`);
    if (seen.has(key)) throw new Error('Duplicate timing candidate');
    seen.add(key);
    return `(binary_id(=${binary}) & test(=${test}))`;
  }).join(' | ');
}

export function runArgs({ manifest, targets }, config, alone = false) {
  return ['nextest', 'run', '--manifest-path', manifest, ...targets, '--locked', '--config-file', config, '--no-tests=fail',
    '--status-level', 'pass', '--failure-output', 'immediate-final', ...(alone ? ['--test-threads', '1'] : [])];
}

export function executedCount(report) {
  const text = report.replace(/\x1b\[[0-9;]*m/g, '');
  return [...text.matchAll(/^\s*Summary\s+\[[^\]]+\]\s+(\d+)\s+tests? run/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
}

export async function captureCommand(command, args, logPath, env = process.env, echo = true, onFailure = detail => firstFailure(detail, { env }), drainMs = OUTPUT_DRAIN_MS) {
  const fd = fs.openSync(logPath, 'w');
  let failure;
  const seen = new Set();
  const detect = () => failureDetector(detail => {
    failure ??= Promise.resolve().then(() => onFailure(detail)).catch(() => {});
  }, failureEvent(env), seen);
  const detectors = [];
  try {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    for (const stream of [child.stdout, child.stderr]) {
      const detector = detect();
      detectors.push(detector);
      stream.on('data', (chunk) => {
        fs.writeSync(fd, chunk);
        if (echo) process.stdout.write(chunk);
        detector.write(chunk);
      });
    }
    const { code: status, signal, error } = await childExit(child, { drainMs });
    for (const detector of detectors) detector.end();
    await failure;
    return { status, signal, error };
  } finally {
    fs.closeSync(fd);
  }
}

export const SLOW_TEST_WARNING_SECONDS = 0.5;

// Every test above the warning line, slowest first, as one step-summary table.
export function slowTestReport(entries, mode, runner) {
  const slow = entries.filter(entry => entry.measuredSeconds > SLOW_TEST_WARNING_SECONDS)
    .sort((left, right) => right.measuredSeconds - left.measuredSeconds);
  if (!slow.length) return { count: 0, markdown: '' };
  const rows = slow.map(entry => `| ${entry.measuredSeconds.toFixed(3)} | ${entry.binary} | ${entry.test} |`);
  const markdown = [`\n### Rust ${mode} tests over ${SLOW_TEST_WARNING_SECONDS} s on ${runner} (${slow.length})\n`,
    '| Seconds | Binary | Test |', '|---:|---|---|', ...rows, ''].join('\n');
  return { count: slow.length, markdown };
}

export function requireTestSuccess(result, report, label, { warn = console.log, summary = process.env.GITHUB_STEP_SUMMARY } = {}) {
  const output = report.replace(/\x1b\[[0-9;]*m/g, '');
  const failedTest = /^\s*(?:FAIL|TIMEOUT)\s+\[/m.test(output) || /\b[1-9]\d* (?:failed|timed out)\b/.test(output);
  if (result.error || result.signal || result.status !== 0 || failedTest) {
    throw new Error(`${label}: ${result.error || result.signal || (failedTest ? 'failed or timed-out test' : result.status)}`);
  }
  const leaks = output.split('\n').filter(line => /^\s*LEAK\s+\[/.test(line) || /\b[1-9]\d* leaky\b/.test(line));
  if (leaks.length) {
    const warning = `::warning::Nextest leaky pass (${label}): ${leaks.map(line => line.trim()).join('; ')}`;
    warn(warning);
    if (summary) fs.appendFileSync(summary, `\n${warning}\n`);
  }
}


const tomlConfig = (filter, listener = false) => `[profile.default]\ndefault-filter = ${JSON.stringify(filter)}\nretries = 0\nfail-fast = false\n${listener ? 'test-threads = 1\n' : ''}slow-timeout = { period = "60s", terminate-after = 5 }\n`;

// compileOnly builds every lane's test binaries and stops, so a CI step can time compilation apart from the run.
async function run(mode, { compileOnly = false } = {}) {
  const lanes = MODES[mode];
  if (!lanes) throw new Error('usage: node scripts/ci-rust-tests.mjs full|platform|embeddings | verify DIR');
  for (const name of ['CODETERM_CONPTY_DIR', 'CODETERM_PLAN_ID', 'CODETERM_TASK_ID']) delete process.env[name];
  if (process.platform === 'linux') process.env.TAURI_CONFIG = TEST_SERVER_RESOURCES;
  const env = { ...process.env, TEST_CAP_SECS: '1800', CODETERM_CONPTY_TEST_ISOLATION: '1' };
  const os = process.env.RUNNER_OS || { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform];
  const shard = mode === 'platform' ? parseShard(process.env.CI_RUST_SHARD) : null;
  const start = performance.now();
  const receipt = { mode, os, run_id: process.env.GITHUB_RUN_ID, repository: process.env.GITHUB_REPOSITORY, run_attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1), producer: process.env.GITHUB_JOB, arch: process.env.RUNNER_ARCH, runner: process.env.RUNNER_NAME, sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), ...(shard ? { shard } : {}), executed: 0, exit: 1, seconds: 0 };
  const label = `${mode}-${os}${shard ? `-${shard.index}of${shard.total}` : ''}`;
  const directory = path.resolve('ci-rust-receipts');
  fs.mkdirSync(directory, { recursive: true });
  const targetEnv = { ...env };
  const timings = [];
  try {
    const narrowed = lanes.map((planned) => mode === 'platform' && !planned.whole ? narrowToPlatformPackages(planned) : planned);
    const selected = shard ? shardLanes(narrowed, shard) : narrowed;
    for (const [at, planned] of lanes.entries()) {
      const lane = selected[at];
      if (!narrowed[at]) { console.log(`[platform] ${planned.lane}: no package holds cfg-gated tests; nothing to compile`); continue; }
      if (!lane) { console.log(`[platform] ${planned.lane}: no package in shard ${shard.index}/${shard.total}`); continue; }
      if (lane !== planned) console.log(`[platform] ${lane.lane}${shard ? ` shard ${shard.index}/${shard.total}` : ''}: compiling ${packagesOf(lane.targets).join(', ')}`);
      const targetDir = testTargetDir(lane, { env: targetEnv, mode });
      if (targetDir) process.env.CARGO_TARGET_DIR = env.CARGO_TARGET_DIR = targetDir;
      console.log(`[rust-tests] ${mode}/${lane.lane} target=${targetDir}`);
      const messages = compile(lane);
      const compiled = messages.split('\n').filter(Boolean).flatMap(line => {
        try { const message = JSON.parse(line); return message.reason === 'compiler-artifact' && !message.fresh ? [message] : []; } catch { return []; }
      }).length;
      console.log(`[rust-tests] ${mode}/${lane.lane} compiled=${compiled}`);
      if (compileOnly) continue;
      const listArgs = ['--manifest-path', lane.manifest, ...lane.targets, '--locked'];
      const testArgs = (config, alone = false) => runArgs(lane, config, alone);
      const config = path.join(directory, `${mode}-${lane.lane}.toml`);
      fs.writeFileSync(config, tomlConfig('all()'));
      let scope = mode === 'embeddings' ? 'package(=codeterm-mem) | (package(=codeterm-service-core) & test(/^mem::/))' : 'all()';
      fs.writeFileSync(config, tomlConfig(scope));
      if (mode === 'platform' && !lane.whole) {
        const rows = classify(lane, messages, config);
        for (const row of rows.filter((r) => r.ignored)) console.log(`[explicit ignore on ${receipt.runner}] ${row.id}: ${row.reason}`);
        scope = platformFilter(rows);
        if (scope === 'none()') continue;
      }
      scope = withOverlayExclusions(scope, OVERLAY, os, lane);
      fs.writeFileSync(config, tomlConfig(scope));
      const listed = jsonCommand(['nextest', 'list', ...listArgs, '--config-file', config, '--message-format', 'json']);
      const selected = Object.values(listed['rust-suites']).flatMap((suite) => Object.entries(suite.testcases)
        .filter(([, test]) => test['filter-match'].status === 'matches')
        .map(([name]) => ({ binary: suite['binary-id'], name })));
      for (const { listener, selected: group } of executionGroups(selected)) {
        const unitFilter = listener ? LISTENER : `not (${LISTENER})`;
        const filter = `(${scope}) & (${unitFilter})`;
        fs.writeFileSync(config, tomlConfig(filter, listener));
        const log = path.join(directory, `${mode}-${lane.lane}-${listener ? 'listener' : 'normal'}.log`);
        const result = await captureCommand(bashInterpreter(), ['scripts/test-capped.sh', '--exec', 'cargo-nextest', ...testArgs(config)], log, env);
        const report = fs.readFileSync(log, 'utf8');
        requireTestSuccess(result, report, `Rust tests failed on ${receipt.runner}`);
        receipt.executed += executedCount(report);
        try { timings.push(...parseTimings(report)); } catch (error) { console.log(`[rust-tests] timings unavailable for ${log}: ${error.message}`); }
        const guard = ['scripts/check-slow-unit-tests.mjs', log];
        const audit = await captureCommand(process.execPath, [...guard, ...(listener ? ['--serial'] : [])], log.replace(/\.log$/, '.audit.log'));
        if (audit.error || audit.status !== 0) throw new Error(`Slow unit ratchet failed on ${receipt.runner}: ${audit.error || audit.status}`);
      }
    }
    if (compileOnly) return;
    if (!receipt.executed) throw new Error('No Rust tests executed');
    receipt.exit = 0;
  } finally {
    // Only the run phase records a receipt; a compile-only pass proves nothing about tests.
    if (!compileOnly) {
      recordReceipt();
      reportSlowTests();
    }
  }

  function reportSlowTests() {
    const { count, markdown } = slowTestReport(timings, mode, receipt.runner);
    if (!count) return;
    fs.writeFileSync(path.join(directory, `slow-tests-${label}.md`), markdown);
    console.log(`::warning::${count} Rust ${mode} tests ran longer than ${SLOW_TEST_WARNING_SECONDS} s; see the job summary`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  }

  function recordReceipt() {
    receipt.seconds = (performance.now() - start) / 1000;
    fs.writeFileSync(path.join(directory, `rust-tests-${label}.json`), JSON.stringify(receipt, null, 2));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\nRust ${mode}${shard ? ` ${shard.index}/${shard.total}` : ''} tests: **${receipt.runner}** (${os} ${receipt.arch}), ${receipt.executed} executed, ${receipt.seconds.toFixed(1)} s, exit ${receipt.exit}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv[2] === 'verify') {
    const dir = process.argv[3];
    const receipts = readReceipts(dir);
    const table = verifyReceipts(receipts);
    console.log(table);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${table}\n`);
  } else await run(process.argv[2], { compileOnly: process.argv[3] === '--compile-only' });
}
