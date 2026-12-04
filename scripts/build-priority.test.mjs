// Caller: node --test scripts/build-priority.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPriorityPlan } from './build-priority.mjs';

const plan = (command, platform, env) => buildPriorityPlan({ command, platform, env });

test('compile and test operations run below normal on every platform', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const command of ['check-queue', 'lane-check', 'nextest', 'test-one', 'build', 'frontend-build', 'release-rust']) {
      assert.equal(plan(command, platform), 'shell', `${platform} ${command}`);
    }
  }
});

test('runtime launches stay normal and compile-then-launch operations can give priority back', () => {
  for (const command of ['dev-prebuilt', 'dev-front', 'e2e', 'kill', 'gateway-status']) {
    assert.equal(plan(command, 'win32'), 'normal', command);
  }
  for (const command of ['dev', 'dev-server', 'install-local']) {
    assert.equal(plan(command, 'win32'), 'shell', command);
    assert.equal(plan(command, 'linux'), 'wrap', command);
  }
});

test('the release runner opt-out keeps full priority', () => {
  for (const command of ['release-bundle', 'dev']) {
    assert.equal(plan(command, 'win32', { CODETERM_BUILD_PRIORITY: 'normal' }), 'normal', command);
  }
});
