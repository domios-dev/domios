import assert from 'node:assert/strict';
import test from 'node:test';
import { assessRunnerLoad, describeRunnerLoad, foreignLoad, parseSelectors, PREFERRED_SELF_HOSTED, sampleHost } from './release-runner-load.mjs';

const GIB = 1024 ** 3;
const windowsLabels = ['self-hosted', 'Windows', 'windows-build', 'host-rog'];
const selectors = parseSelectors({ CI_WINDOWS_RUNNER: JSON.stringify(windowsLabels) }, {});
const runner = (overrides = {}) => ({ name: 'rog-windows-x64', status: 'online', busy: false,
  labels: windowsLabels.map(name => ({ name })), ...overrides });
const idle = { reachable: true, free: 24 * GIB, total: 31 * GIB, load: [1, 1, 1], cpus: 16 };
const modelServer = { ...idle, free: 6 * GIB };
const windows = rows => rows.find(row => row.key === 'CI_WINDOWS_RUNNER');

test('unset selectors are hosted; an idle unloaded self-hosted runner keeps its labels', () => {
  const rows = assessRunnerLoad({ selectors, runners: [runner()], samples: { rog: idle } });
  assert.ok(rows.filter(row => row.key !== 'CI_WINDOWS_RUNNER').every(row => row.status === 'hosted'));
  assert.deepEqual(windows(rows), { ...windows(rows), status: 'ok', route: windowsLabels, runners: ['rog-windows-x64'], write: false });
  assert.ok(rows.every(row => !row.write));
});

test('a runner host under foreign memory or cpu pressure is reported and routes to the hosted image', () => {
  const row = windows(assessRunnerLoad({ selectors, runners: [runner()], samples: { rog: modelServer } }));
  assert.equal(row.status, 'loaded');
  assert.equal(row.route, 'windows-2025');
  assert.match(describeRunnerLoad([row])[0],
    /^LOADED +CI_WINDOWS_RUNNER: rog-windows-x64: memory pressure: 6\.0 of 31\.0 GiB free, need 12 -> route hosted windows-2025 \(variable write\)$/);
  assert.equal(row.write, true);
  const busyCpu = windows(assessRunnerLoad({ selectors, runners: [runner()], samples: { rog: { ...idle, load: [15, 14, 12] } } }));
  assert.match(busyCpu.reasons[0], /cpu pressure: load 15\.0 on 16 cpus/);
});

test('busy or offline runners and sampled overload never hold a release on a self-hosted runner', () => {
  for (const [runners, samples, status, reason] of [
    [[runner({ busy: true })], { rog: idle }, 'loaded', /busy with a foreign job/],
    [[runner({ busy: true })], { rog: { reachable: false, error: 'HTTP 403' } }, 'loaded', /busy with a foreign job/],
    [[runner({ status: 'offline' })], { rog: idle }, 'offline', /no online runner/],
    [[runner()], {}, 'loaded', /host not sampled/],
    [[runner({ labels: windowsLabels.slice(0, 3).map(name => ({ name })) })], { rog: idle }, 'offline', /no online runner/],
  ]) {
    const row = windows(assessRunnerLoad({ selectors, runners, samples }));
    assert.equal(row.status, status);
    assert.equal(row.route, 'windows-2025');
    assert.match(row.reasons.join('; '), reason);
  }
});

test('an online idle runner whose host cannot be sampled stays self-hosted with load unverified', () => {
  const row = windows(assessRunnerLoad({ selectors, runners: [runner()],
    samples: { rog: { reachable: false, error: 'HTTP 403' } } }));
  assert.deepEqual([row.status, row.route, row.write], ['unverified', windowsLabels, false]);
  assert.match(describeRunnerLoad([row])[0], /^UNVERIFIED CI_WINDOWS_RUNNER: rog-windows-x64: load unverified \(HTTP 403\) -> keep self-hosted$/);
  // GitHub decides whether the runner can take the job; a host missing from the mesh only loses its load sample.
  const offMesh = windows(assessRunnerLoad({ selectors, runners: [runner()],
    samples: { rog: { reachable: false, error: 'mesh peer rog is not online' } } }));
  assert.deepEqual([offMesh.status, offMesh.route], ['unverified', windowsLabels]);
  // A sampled healthy runner wins over an unverified one.
  const other = runner({ name: 'blackstar-windows-x64', labels: [...windowsLabels.slice(0, 3), 'host-blackstar'].map(name => ({ name })) });
  const both = windows(assessRunnerLoad({ selectors: parseSelectors({ CI_WINDOWS_RUNNER: JSON.stringify(windowsLabels.slice(0, 3)) }, {}),
    runners: [runner(), other], samples: { rog: { reachable: false, error: 'HTTP 403' }, blackstar: idle } }));
  assert.deepEqual([both.status, both.runners], ['ok', ['blackstar-windows-x64']]);
});

test('a release selector routed hosted earlier returns to its preferred runner, and only differing values are written', () => {
  const rog = ['self-hosted', 'Windows', 'host-rog', 'windows-x64-build'];
  const eight = ['self-hosted', 'macOS', 'ARM64', 'codeterm-builder', 'host-eight'];
  const preferences = { RELEASE_WINDOWS_X64_RUNNER: rog, RELEASE_MACOS_ARM64_RUNNER: eight };
  const variables = { RELEASE_WINDOWS_X64_RUNNER: '"windows-2025"', RELEASE_MACOS_ARM64_RUNNER: '"macos-15"' };
  const runners = [runner({ labels: [...rog, 'windows-arm64-build'].map(name => ({ name })) }),
    runner({ name: 'codeterm-builder-2', labels: eight.map(name => ({ name })) })];
  const rows = assessRunnerLoad({ selectors: parseSelectors(variables, preferences), runners,
    samples: { rog: { reachable: false, error: 'HTTP 403' }, eight: { reachable: false, error: 'mesh peer eight is not online' } } });
  const byKey = Object.fromEntries(rows.map(row => [row.key, row]));
  assert.deepEqual([byKey.RELEASE_WINDOWS_X64_RUNNER.status, byKey.RELEASE_WINDOWS_X64_RUNNER.route, byKey.RELEASE_WINDOWS_X64_RUNNER.write],
    ['unverified', rog, true]);
  assert.deepEqual([byKey.RELEASE_MACOS_ARM64_RUNNER.status, byKey.RELEASE_MACOS_ARM64_RUNNER.route, byKey.RELEASE_MACOS_ARM64_RUNNER.write],
    ['unverified', eight, true]);
  // A busy preferred runner leaves an already hosted variable untouched.
  const busy = assessRunnerLoad({ selectors: parseSelectors(variables, preferences), samples: {},
    runners: runners.map(row => ({ ...row, busy: true })) });
  assert.deepEqual(busy.filter(row => row.preferred).map(row => [row.status, row.write]), [['loaded', false], ['loaded', false]]);
  // The tracked preferences are valid self-hosted label arrays for release selectors only.
  for (const [key, labels] of Object.entries(PREFERRED_SELF_HOSTED)) {
    assert.match(key, /^RELEASE_/);
    assert.ok(labels.includes('self-hosted') && labels.some(label => label.startsWith('host-')), key);
  }
});

test('one healthy runner among loaded ones keeps the selector self-hosted', () => {
  const other = runner({ name: 'blackstar-windows-x64', labels: [...windowsLabels.slice(0, 3), 'host-blackstar'].map(name => ({ name })) });
  const rows = assessRunnerLoad({ selectors: parseSelectors({ CI_WINDOWS_RUNNER: JSON.stringify(windowsLabels.slice(0, 3)) }, {}),
    runners: [runner(), other], samples: { rog: modelServer, blackstar: idle } });
  assert.deepEqual(windows(rows).runners, ['blackstar-windows-x64']);
});

test('a remote host is sampled through the read-only machine-load command and never opens a tab', () => {
  const calls = [];
  const load = { state: 'ok', cpu_percent: 12.5, cpus: 16, memory_available_bytes: 24 * GIB, memory_total_bytes: 31 * GIB };
  const run = (answer, online = true) => (_command, args) => {
    calls.push(args.join(' '));
    if (args[1] === 'status') return { result: { account_mesh: { local_installation_id: 'own', pairs: [{ name: 'ROG', online }] } } };
    if (args[1] === 'peers') return { result: { installations: [{ installation_id: 'own', name: 'desk' }] } };
    if (answer instanceof Error) throw answer;
    return { result: answer };
  };
  const sample = sampleHost('rog', { run: run(load) });
  assert.deepEqual(sample, { reachable: true, free: 24 * GIB, total: 31 * GIB, cpuPercent: 12.5, cpus: 16 });
  assert.deepEqual(calls.at(-1), 'machine-load --mesh ROG --json');
  assert.ok(calls.every(call => !call.startsWith('tab ')));
  assert.deepEqual(foreignLoad(sample), []);
  assert.match(foreignLoad({ ...sample, cpuPercent: 97 })[0], /cpu pressure: 97% of 16 cpus/);
  assert.match(foreignLoad({ ...sample, free: 6 * GIB })[0], /memory pressure/);

  const unmeasured = sampleHost('rog', { run: run({ ...load, memory_available_bytes: null }) });
  assert.deepEqual(unmeasured, { reachable: false, error: 'peer reported no memory sample' });
  const old = Object.assign(new Error('Command failed'), { stdout: '{"ok":false,"error":{"message":"HTTP 404"}}', stderr: '' });
  assert.deepEqual(sampleHost('rog', { run: run(old) }), { reachable: false, error: 'HTTP 404' });
  assert.equal(sampleHost('rog', { run: run(load, false) }).reachable, false);
});

test('invalid selector values refuse instead of guessing a route', () => {
  assert.throws(() => parseSelectors({ CI_WINDOWS_RUNNER: '["windows-build"]' }), /Invalid CI_WINDOWS_RUNNER/);
  assert.equal(parseSelectors({ CI_LINUX_RUST_FULL_RUNNER: 'hosted' }).find(row => row.key === 'CI_LINUX_RUST_FULL_RUNNER').value, 'ubuntu-24.04');
});
