// Caller: node --test scripts/build-incidents.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { bashInterpreter } from './bash-interpreter.mjs';
import { jobTabOf } from './build-peer-lib.mjs';
import { busyLaunchMessage, recoveryCommand, tabState, timedTabRefusal } from './dev-launch-refusals.mjs';

test('a peer job dispatches only when the reply names its tab', () => {
  assert.deepEqual(jobTabOf('p', { status: 0, stdout: '{"result":{"tab_id":"t1"}}', stderr: '' }), { tabId: 't1' });
  for (const reply of [
    { status: 1, stdout: '', stderr: 'HTTP 403' },
    { status: 0, stdout: '{"result":{"code":"HTTP 403"}}', stderr: '' },
    { status: 0, stdout: 'HTTP 403', stderr: '' },
  ]) assert.match(jobTabOf('p', reply).refusal, /^peer p refused the job tab: .*HTTP 403/);
});

test('the notify wrapper keeps the refused step exit status', () => {
  const script = 'source scripts/dev-notify.sh; REPORT_NOTIFY_FUNCTION=true; d="$(mktemp -d)"; '
    + `report_run_stream "$d/sent" tab check-queue step "$d/log" bash -c 'echo "ERROR: peer p refused the job tab"; exit 2'; `
    + 'status=$?; rm -rf "$d"; exit "$status"';
  const run = spawnSync(bashInterpreter(), ['-c', script], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr);
});

test('a busy launch lock names its owner and the instance-scoped recovery', () => {
  assert.equal(tabState(0, ''), 'open');
  assert.equal(tabState(1, '{"error":{"code":"not_found"}}'), 'gone');
  assert.equal(tabState(1, 'daemon unreachable'), 'unknown');
  const recovery = recoveryCommand({}, 'win32');
  const message = busyLaunchMessage({ root: 'r', record: { pid: 7, tab: 't1' }, state: 'gone', recovery });
  assert.match(message, /pid 7 .*tab t1 \(gone\).*\.\/build\.ps1 kill$/);
  assert.doesNotMatch(busyLaunchMessage({ root: 'r', record: null, state: 'unknown', recovery }), /gone/);
  assert.equal(recoveryCommand({ CODETERM_DEV_INSTANCE: 'p0', CODETERM_DEV_API_PORT: '7786' }, 'linux'),
    "CODETERM_DEV_INSTANCE='p0' CODETERM_DEV_API_PORT='7786' ./build.sh kill");
});

test('only a tab with a command timeout refuses dev --wait', () => {
  const model = deadline => ({ result: [{ tab_id: 't1', utility_deadline: deadline }] });
  assert.match(timedTabRefusal(model({ duration_ms: 3_600_000 }), 't1'), /60m .*--purpose dev` tab without timeout/);
  for (const value of [model(null), model(undefined), null]) assert.equal(timedTabRefusal(value, 't1'), null);
});
