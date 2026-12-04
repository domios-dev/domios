import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UPDATE_MARKER, holdUpdate, releaseUpdate } from './dev-server.mjs';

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
