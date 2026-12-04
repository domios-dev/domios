// Caller: node --test scripts/build-priority.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPriorityPlan } from './build-priority.mjs';

const plan = (command, platform, env) => buildPriorityPlan({ command, platform, env });
const background = { CODETERM_BUILD_PRIORITY: 'background' };

test('builds, tests and launches run at normal priority by default', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const command of ['nextest', 'test-one', 'build', 'dev', 'dev-server', 'dev-prebuilt', 'release-rust']) {
      assert.equal(plan(command, platform), 'normal', `${platform} ${command}`);
    }
  }
});

test('the background opt-in lowers compile and test trees and gives priority back on launch', () => {
  for (const command of ['check-queue', 'lane-check', 'nextest', 'test-one', 'build', 'frontend-build', 'release-rust']) {
    assert.equal(plan(command, 'linux', background), 'shell', command);
  }
  for (const command of ['dev', 'dev-server', 'install-local']) {
    assert.equal(plan(command, 'win32', background), 'shell', command);
    assert.equal(plan(command, 'linux', background), 'wrap', command);
  }
  for (const command of ['dev-prebuilt', 'dev-front', 'kill']) {
    assert.equal(plan(command, 'win32', background), 'normal', command);
  }
});
