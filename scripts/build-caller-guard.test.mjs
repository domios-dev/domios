// Caller: node --test scripts/build-caller-guard.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REFUSAL_MESSAGE, decideBuildCaller } from './build-caller-guard.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bound = { task_id: 't' };
const utility = (creator) => ({ utility_created_at: 1, spawned_by_tab_id: creator });
const tabs = {
  worker: { role: 'Worker', task_binding: bound },
  reviewer: { role: 'Reviewer', task_binding: bound },
  unbound: { role: 'Worker' },
  orchestrator: { role: 'Orchestrator' },
  manager: { role: 'release_manager', task_binding: bound },
  qa: { role: 'Worker', role_profile: 'qa', task_binding: bound },
  qaWorkerShell: utility('qa'),
  qaShell: utility('orchestrator'),
  humanShell: utility(undefined),
  workerShell: utility('worker'),
  plain: {},
};
const compiles = ['test-one', 'nextest', 'lane-check', 'check', 'check-queue', 'dev', 'dev-server', 'dev-back', 'build', 'clippy', 'types-export'];
const others = ['fmt', 'frontend', 'frontend-build', 'gateway-status', 'check-queue-probe', 'dev-prebuilt', 'kill'];

test('role and operation decide the refusal', () => {
  const refused = ['worker', 'reviewer', 'workerShell'];
  for (const tabId of [...Object.keys(tabs), undefined]) {
    for (const operation of [...compiles, ...others]) {
      const expected = refused.includes(tabId) && compiles.includes(operation) ? 'refuse' : 'allow';
      assert.equal(decideBuildCaller({ operation, tabId, inspect: (id) => tabs[id] }), expected, `${tabId} ${operation}`);
    }
  }
});

test('an unreadable tab falls back to the launch role', () => {
  const decide = (env) => decideBuildCaller({ operation: 'nextest', tabId: 'x', env, inspect: () => null });
  assert.equal(decide({ CODETERM_ROLE: 'Worker', CODETERM_TASK_ID: 't' }), 'refuse');
  assert.equal(decide({ CODETERM_ROLE: 'Orchestrator' }), 'allow');
  assert.equal(decide({}), 'allow');
});

test('build.sh and the gateway refuse a fake Worker tab with exit 77', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'cli.mjs').replaceAll('\\', '/');
  fs.writeFileSync(cli, `const tabs = ${JSON.stringify(tabs)};
console.log(JSON.stringify({ result: [tabs[process.argv.at(-1)]] }));\n`);
  const bash = (args, tabId) => spawnSync('bash', args, {
    cwd: root, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, CODETERM_TAB_ID: tabId, CODETERM_CLI_PATH: cli, FIXTURE: dir.replaceAll('\\', '/') },
  });

  // lane-check without packages cannot compile even if the guard regresses.
  const entry = bash(['build.sh', 'lane-check'], 'worker');
  assert.equal(entry.status, 77, entry.stderr);
  assert.ok(entry.stderr.includes(REFUSAL_MESSAGE), entry.stderr);

  const gateway = ['-c', 'source scripts/build-gateway.sh; ct_gateway_set_fixture_dir "$FIXTURE/gw"; ct_gateway_acquire "test-one pty x"'];
  const refused = bash(gateway, 'reviewer');
  assert.equal(refused.status, 77, refused.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'gw')), false, 'a refused caller leaves no gateway job');

  const guard = (operation) => ['-c', `source scripts/build-caller-guard.sh; ct_refuse_worker_rust_compile ${operation}`];
  for (const [operation, tabId] of [['nextest', 'orchestrator'], ['dev', 'qaShell'], ['fmt', 'worker'], ['build', '']]) {
    const allowed = bash(guard(operation), tabId);
    assert.equal(allowed.status, 0, `${tabId} ${operation}: ${allowed.stderr}`);
  }
});
