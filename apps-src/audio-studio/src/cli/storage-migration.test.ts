import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { HOST_DATA_ENV, MIGRATION_MARKER, legacyDataRoot, resolveDataRoot } from './data-root.mjs';
import { registerWriter } from './storage-fence.mjs';
import { migrationDryRun, migrateStorage } from './storage-migration.mjs';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() { const root = await mkdtemp(path.join(tmpdir(), 'aus-migrate-')); roots.push(root); return root; }

it('uses the host root for new data, preserves legacy data until a marker, and reads that marker offline', async () => {
  const root = await fixture(); const env = { LOCALAPPDATA: root, HOME: root, XDG_DATA_HOME: root, [HOST_DATA_ENV]: path.join(root, 'host') };
  const legacy = legacyDataRoot(env); expect(resolveDataRoot(env)).toBe(path.join(root, 'host', 'migrated-data'));
  await mkdir(legacy); await writeFile(path.join(legacy, 'project'), 'legacy'); expect(resolveDataRoot(env)).toBe(legacy);
  const dataRoot = path.join(root, 'host', 'migrated-data');
  await writeFile(path.join(legacy, MIGRATION_MARKER), JSON.stringify({ version: 1, dataRoot }));
  expect(resolveDataRoot(env)).toBe(dataRoot);
  const { [HOST_DATA_ENV]: ignored, ...offline } = env;
  expect(resolveDataRoot(offline)).toBe(dataRoot);
  expect(() => resolveDataRoot({ ...env, [HOST_DATA_ENV]: path.join(root, 'other') })).toThrow();
});

it('fences writers, resumes copied files, verifies hashes and publishes the marker only after success', async () => {
  const root = await fixture(), source = path.join(root, 'old'), dest = path.join(root, 'host');
  await mkdir(path.join(source, 'projects'), { recursive: true });
  await mkdir(path.join(source, 'renders'), { recursive: true });
  await mkdir(path.join(source, 'discovery'), { recursive: true });
  await writeFile(path.join(source, 'projects', 'history.json'), 'history');
  await writeFile(path.join(source, 'renders', 'pinned.wav'), 'pinned');
  await writeFile(path.join(source, 'discovery', 'cache.json'), '{}');
  const plan = await migrationDryRun(source, dest); expect(plan.files).toBe(2); expect(plan.bytes).toBe(13);
  const check = async () => {};
  const release = await registerWriter(source);
  await expect(migrateStorage(source, dest, { assertNoLiveBackends: check })).rejects.toThrow('writer fence');
  await release();
  await mkdir(path.join(dest, 'migrated-data', 'projects'), { recursive: true });
  await writeFile(path.join(dest, 'migrated-data', 'projects', 'history.json'), 'history');
  await expect(migrateStorage(source, dest, { assertNoLiveBackends: async () => { throw new Error('live backend'); } })).rejects.toThrow('live backend');
  await expect(readFile(path.join(source, MIGRATION_MARKER))).rejects.toMatchObject({ code: 'ENOENT' });
  const result = await migrateStorage(source, dest, { assertNoLiveBackends: check });
  expect(result.files).toBe(2);
  expect(await readFile(path.join(dest, 'migrated-data', 'renders', 'pinned.wav'), 'utf8')).toBe('pinned');
  expect(await readFile(path.join(source, 'projects', 'history.json'), 'utf8')).toBe('history');
  expect((await migrateStorage(source, dest, { assertNoLiveBackends: check })).alreadyMigrated).toBe(true);
});

it('refuses conflicting copied files and leaves the marker absent', async () => {
  const root = await fixture(), source = path.join(root, 'old'), dest = path.join(root, 'host');
  await mkdir(source); await writeFile(path.join(source, 'project'), 'original');
  await mkdir(path.join(dest, 'migrated-data'), { recursive: true }); await writeFile(path.join(dest, 'migrated-data', 'project'), 'different');
  await expect(migrateStorage(source, dest, { assertNoLiveBackends: async () => {} })).rejects.toThrow('Conflicting');
  await expect(readFile(path.join(source, MIGRATION_MARKER))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('holds the migration gate against a new backend and rejects external config roots', async () => {
  const root = await fixture(), source = path.join(root, 'old'), dest = path.join(root, 'host');
  await mkdir(source); await writeFile(path.join(source, 'project'), 'original');
  await expect(migrateStorage(source, dest, { assertNoLiveBackends: async () => {
    await expect(registerWriter(source)).rejects.toThrow('fence is held');
    throw new Error('test interruption');
  } })).rejects.toThrow('test interruption');
  await writeFile(path.join(source, 'aus.config.json'), JSON.stringify({ renderRoot: '../outside' }));
  await expect(migrateStorage(source, dest, { assertNoLiveBackends: async () => {} })).rejects.toThrow('relative contained renderRoot');
  await expect(readFile(path.join(source, MIGRATION_MARKER))).rejects.toMatchObject({ code: 'ENOENT' });
});
