import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MIGRATION_MARKER } from './data-root.mjs';
import { withMigrationFence } from './storage-fence.mjs';

async function walk(root, rel = '', source = false) {
  const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(rel, entry.name);
    if (source && !rel && (entry.name === MIGRATION_MARKER || entry.name === 'discovery' || entry.name.startsWith(`${MIGRATION_MARKER}.`))) continue;
    if (entry.isDirectory()) {
      files.push({ path: child, type: 'directory', size: 0 });
      files.push(...await walk(root, child, source));
    } else if (entry.isFile()) files.push({ path: child, type: 'file', size: (await fs.stat(path.join(root, child))).size });
    else throw new Error(`Unsupported filesystem entry: ${child}`);
  }
  return files;
}
async function hash(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
function validateRoots(source, destination) {
  source = path.resolve(source); destination = path.resolve(destination);
  const inside = (a, b) => a === b || (!path.relative(a, b).startsWith('..') && !path.isAbsolute(path.relative(a, b)));
  if (inside(source, destination) || inside(destination, source)) throw new Error('Source and destination must be separate trees');
  return { source, destination, dataRoot: path.join(destination, 'migrated-data') };
}
export async function migrationDryRun(source, destination) {
  const roots = validateRoots(source, destination);
  const files = await walk(roots.source, '', true);
  return { ...roots, files: files.filter((f) => f.type === 'file').length, bytes: files.reduce((sum, f) => sum + f.size, 0), plan: ['Stop all Audio Studio backends and render jobs', 'Acquire writer fence and check live discovery', 'Copy to destination, resume verified files', 'Verify sizes and SHA-256 for every file', 'Atomically publish source marker', 'Retain source and discovery until owner approves deletion'] };
}
// Caller must independently check that all old-version backends are stopped.
// A mandatory callback probes live discovery while the fence is held.
export async function migrateStorage(source, destination, { assertNoLiveBackends } = {}) {
  if (typeof assertNoLiveBackends !== 'function') throw new Error('Live-backend check is required');
  const roots = validateRoots(source, destination);
  return withMigrationFence(roots.source, () => withMigrationFence(roots.dataRoot, async () => {
    await assertNoLiveBackends();
    const markerPath = path.join(roots.source, MIGRATION_MARKER);
    try {
      const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
      if (marker.version !== 1 || path.resolve(marker.dataRoot) !== roots.dataRoot) throw new Error('Migration marker points elsewhere');
      return { ...roots, alreadyMigrated: true };
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    try {
      const config = JSON.parse(await fs.readFile(path.join(roots.source, 'aus.config.json'), 'utf8'));
      for (const key of ['projectsRoot', 'renderRoot']) {
        const value = config[key];
        if (typeof value !== 'string') continue;
        const relative = path.relative(roots.source, path.resolve(roots.source, value));
        if (path.isAbsolute(value) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error(`Migration requires a relative contained ${key}; review the config first`);
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const files = await walk(roots.source, '', true);
    await fs.mkdir(roots.destination, { recursive: true });
    const sourceReal = await fs.realpath(roots.source);
    const destinationReal = await fs.realpath(roots.destination);
    validateRoots(sourceReal, destinationReal);
    await fs.mkdir(roots.dataRoot, { recursive: true });
    if ((await fs.lstat(roots.dataRoot)).isSymbolicLink()) throw new Error('Destination data root is a symlink');
    const tempDir = path.join(roots.destination, '.aus-migration-temp');
    await fs.mkdir(tempDir, { recursive: true });
    if ((await fs.lstat(tempDir)).isSymbolicLink()) throw new Error('Migration temporary directory is a symlink');
    for (const file of files) {
      const from = path.join(roots.source, file.path), to = path.join(roots.dataRoot, file.path);
      let dir = roots.dataRoot;
      const directory = file.type === 'directory' ? file.path : path.dirname(file.path);
      for (const component of directory.split(path.sep).filter((part) => part && part !== '.')) {
        dir = path.join(dir, component);
        try { await fs.mkdir(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const stat = await fs.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe destination directory: ${dir}`);
      }
      if (file.type === 'directory') continue;
      try {
        const existing = await fs.lstat(to);
        if (!existing.isFile() || existing.size !== file.size || await hash(from) !== await hash(to)) throw new Error(`Conflicting destination file: ${file.path}`);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        const temp = path.join(tempDir, crypto.randomUUID());
        await fs.copyFile(from, temp, 1);
        if ((await fs.stat(temp)).size !== file.size || await hash(from) !== await hash(temp)) throw new Error(`Copy verification failed: ${file.path}`);
        // Exclusive link prevents clobbering an independently created destination file.
        await fs.link(temp, to);
        await fs.unlink(temp);
      }
    }
    const after = await walk(roots.source, '', true), copied = await walk(roots.dataRoot);
    if (JSON.stringify(files) !== JSON.stringify(after) || JSON.stringify(files) !== JSON.stringify(copied)) throw new Error('Inventory changed or destination contains extra files');
    for (const file of files.filter((entry) => entry.type === 'file')) if (await hash(path.join(roots.source, file.path)) !== await hash(path.join(roots.dataRoot, file.path))) throw new Error(`Final hash mismatch: ${file.path}`);
    const tmpMarker = path.join(roots.source, `${MIGRATION_MARKER}.${crypto.randomUUID()}.tmp`);
    await fs.writeFile(tmpMarker, JSON.stringify({ version: 1, dataRoot: roots.dataRoot }) + '\n', { flag: 'wx' });
    await fs.link(tmpMarker, markerPath);
    await fs.unlink(tmpMarker);
    return { ...roots, alreadyMigrated: false, files: files.filter((f) => f.type === 'file').length };
  }));
}
