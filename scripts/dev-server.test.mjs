import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UPDATE_MARKER, holdUpdate, releaseUpdate, startWithRecovery, validateReady } from './dev-server.mjs';

test('a server swap holds the update marker from stop until start completes', () => {
  const data = mkdtempSync(path.join(tmpdir(), 'opaque-dev-data-'));
  try {
    const marker = path.join(data, UPDATE_MARKER);
    holdUpdate(data);
    assert.ok(existsSync(marker));
    releaseUpdate(data);
    assert.ok(!existsSync(marker));
    releaseUpdate(data);
    assert.ok(!existsSync(marker));
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test('the marker name matches the client contract', () => {
  assert.equal(UPDATE_MARKER, 'server-update.pending');
});


test('a failed launch succeeds only when the selected server is independently verified after release', async () => {
  const events = [];
  const target = { identity: 'selected' };
  const ready = { epoch: 'exact' };
  const result = await startWithRecovery(target,
    async () => { throw Error('launch deadline'); },
    async actual => { events.push(['inspect', actual]); return ready; },
    () => events.push(['release']));
  assert.equal(result, ready);
  assert.deepEqual(events, [['release'], ['inspect', target]]);
  await assert.rejects(startWithRecovery(target,
    async () => { throw Error('launch deadline'); },
    async () => { throw Error('foreign server'); },
    () => {}), /launch deadline/);
});


test('reattachment proof refuses a different server identity or artifact', async () => {
  const target = { identity: { data: '/instance', config: '/instance/config.toml' }, executable: '/server', resources: '/resources', build: 'build', port: 7686 };
  const ready = { protocol: 2, api_version: 1, build: 'build', epoch: 'epoch', instance_id: 'instance', process: { pid: 7, created: 'born', executable: '/server' }, resources: '/resources', api_address: '127.0.0.1:7686', identity: target.identity };
  // Readiness validation uses the same API version as the component manifest.
  const { SUPPORTED_API_VERSION } = await import('./package-server-component-manifest.mjs');
  ready.api_version = SUPPORTED_API_VERSION;
  const launch = async () => { throw Error('launch deadline'); };
  const inspectReady = async selected => { validateReady(ready, selected); return ready; };
  assert.equal(await startWithRecovery(target, launch, inspectReady, () => {}), ready);
  for (const foreign of [
    { ...ready, build: 'other' },
    { ...ready, identity: { ...ready.identity, data: '/other' } },
    { ...ready, process: { ...ready.process, executable: '/other' } },
  ]) {
    await assert.rejects(startWithRecovery(target, launch, async selected => {
      validateReady(foreign, selected);
      return foreign;
    }, () => {}), /launch deadline/);
  }
});
