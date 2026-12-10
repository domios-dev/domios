import assert from 'node:assert/strict';
import test from 'node:test';
import { assessRunnerLoad, describeRunnerLoad, parseProbeOutput, parseSelectors } from './release-runner-load.mjs';

const GIB = 1024 ** 3;
const windowsLabels = ['self-hosted', 'Windows', 'windows-build', 'host-rog'];
const selectors = parseSelectors({ CI_WINDOWS_RUNNER: JSON.stringify(windowsLabels) });
const runner = (overrides = {}) => ({ name: 'rog-windows-x64', status: 'online', busy: false,
  labels: windowsLabels.map(name => ({ name })), ...overrides });
const idle = { reachable: true, free: 24 * GIB, total: 31 * GIB, load: [1, 1, 1], cpus: 16 };
const modelServer = { ...idle, free: 6 * GIB };
const windows = rows => rows.find(row => row.key === 'CI_WINDOWS_RUNNER');

test('unset selectors are hosted; an idle unloaded self-hosted runner keeps its labels', () => {
  const rows = assessRunnerLoad({ selectors, runners: [runner()], samples: { rog: idle } });
  assert.ok(rows.filter(row => row.key !== 'CI_WINDOWS_RUNNER').every(row => row.status === 'hosted'));
  assert.deepEqual(windows(rows), { ...windows(rows), status: 'ok', route: windowsLabels, runners: ['rog-windows-x64'] });
});

test('a runner host under foreign memory or cpu pressure is reported and routes to the hosted image', () => {
  const row = windows(assessRunnerLoad({ selectors, runners: [runner()], samples: { rog: modelServer } }));
  assert.equal(row.status, 'loaded');
  assert.equal(row.route, 'windows-2025');
  assert.match(describeRunnerLoad([row])[0],
    /^LOADED +CI_WINDOWS_RUNNER: rog-windows-x64: memory pressure: 6\.0 of 31\.0 GiB free, need 12 -> route hosted windows-2025$/);
  const busyCpu = windows(assessRunnerLoad({ selectors, runners: [runner()], samples: { rog: { ...idle, load: [15, 14, 12] } } }));
  assert.match(busyCpu.reasons[0], /cpu pressure: load 15\.0 on 16 cpus/);
});

test('busy, offline or unverifiable hosts never hold a release on a self-hosted runner', () => {
  for (const [runners, samples, status, reason] of [
    [[runner({ busy: true })], { rog: idle }, 'loaded', /busy with a foreign job/],
    [[runner({ status: 'offline' })], { rog: idle }, 'offline', /no online runner/],
    [[runner()], { rog: { reachable: false, error: 'HTTP 403' } }, 'loaded', /load unverifiable \(HTTP 403\)/],
    [[runner()], {}, 'loaded', /host not sampled/],
    [[runner({ labels: windowsLabels.slice(0, 3).map(name => ({ name })) })], { rog: idle }, 'offline', /no online runner/],
  ]) {
    const row = windows(assessRunnerLoad({ selectors, runners, samples }));
    assert.equal(row.status, status);
    assert.equal(row.route, 'windows-2025');
    assert.match(row.reasons.join('; '), reason);
  }
});

test('one healthy runner among loaded ones keeps the selector self-hosted', () => {
  const other = runner({ name: 'blackstar-windows-x64', labels: [...windowsLabels.slice(0, 3), 'host-blackstar'].map(name => ({ name })) });
  const rows = assessRunnerLoad({ selectors: parseSelectors({ CI_WINDOWS_RUNNER: JSON.stringify(windowsLabels.slice(0, 3)) }),
    runners: [runner(), other], samples: { rog: modelServer, blackstar: idle } });
  assert.deepEqual(windows(rows).runners, ['blackstar-windows-x64']);
});

test('the probe tab output yields the last sample line; anything else is unverifiable', () => {
  const echo = 'PS> node -e "...JSON.stringify({free:o.freemem()})"\n{"free":1,"total":2,"load":[0,0,0],"cpus":4,"platform":"win32"}';
  assert.deepEqual(parseProbeOutput(echo), { reachable: true, free: 1, total: 2, load: [0, 0, 0], cpus: 4, platform: 'win32' });
  assert.throws(() => parseProbeOutput('node: command not found'), /no sample/);
});

test('invalid selector values refuse instead of guessing a route', () => {
  assert.throws(() => parseSelectors({ CI_WINDOWS_RUNNER: '["windows-build"]' }), /Invalid CI_WINDOWS_RUNNER/);
  assert.equal(parseSelectors({ CI_LINUX_RUST_FULL_RUNNER: 'hosted' }).find(row => row.key === 'CI_LINUX_RUST_FULL_RUNNER').value, 'ubuntu-24.04');
});
