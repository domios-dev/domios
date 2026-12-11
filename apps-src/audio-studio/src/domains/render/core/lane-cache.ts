import { projectExists } from '../../../../server/project-locator.mjs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { withProjectFileLock } from '../../../../server/lock';
import { SLUG_REGEX } from '../../../../server/schemas';
import { writeFileAtomic } from './contract-writer';

export const PREVIEW_CACHE_MAX_BYTES = 200 * 1024 * 1024;
export const PREVIEW_CACHE_TOTAL_MAX_BYTES = 1024 * 1024 * 1024;
/** Each preview is a whole-song WAV; older ones are never played again once a newer one exists. */
export const PREVIEW_CACHE_KEEP_FILES = 2;

type CacheEntry = { file: string; size: number; mtime: number };
async function entries(dir: string): Promise<CacheEntry[]> {
  let names;
  try { names = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const result: CacheEntry[] = [];
  for (const entry of names) {
    if (!entry.isFile() || !/^rev-\d+-bars-[a-zA-Z0-9._-]+\.wav$/.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try { const stat = await fs.stat(file); result.push({ file, size: stat.size, mtime: stat.mtimeMs }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return result;
}
function selectOverBudget(files: CacheEntry[], limit: number, maxFiles = Number.POSITIVE_INFINITY): CacheEntry[] {
  files.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
  let used = 0, kept = 0;
  return files.filter(file => {
    if (kept < maxFiles && used + file.size <= Math.max(0, limit)) { used += file.size; kept++; return false; }
    return true;
  });
}
async function deleteEntries(files: CacheEntry[]): Promise<void> {
  for (const file of files) await fs.unlink(file.file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
}
async function enforceBudget(files: CacheEntry[], limit: number, maxFiles?: number): Promise<void> {
  await deleteEntries(selectOverBudget(files, limit, maxFiles));
}

export async function prunePreviewCaches(projectsRoot: string, dryRun = false): Promise<string[]> {
  try { await fs.access(projectsRoot); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  return withProjectFileLock(projectsRoot, async () => {
    let projects;
    try { projects = await fs.readdir(projectsRoot, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const all: CacheEntry[] = [], removed: CacheEntry[] = [];
    for (const project of projects) {
      if (!project.isDirectory() || !SLUG_REGEX.test(project.name)) continue;
      const files = await entries(path.join(projectsRoot, project.name, 'cache', 'preview'));
      const excess = selectOverBudget(files, PREVIEW_CACHE_MAX_BYTES, PREVIEW_CACHE_KEEP_FILES);
      removed.push(...excess);
      const excluded = new Set(excess.map(e => e.file));
      all.push(...files.filter(e => !excluded.has(e.file)));
    }
    removed.push(...selectOverBudget(all, PREVIEW_CACHE_TOTAL_MAX_BYTES));
    if (!dryRun) await deleteEntries(removed);
    return removed.map(e => e.file);
  }, { slug: 'preview-budget' });
}

/** All preview writers share the workspace lock before scanning the global budget. */
export async function writePreviewCache(params: {
  projectDir: string; revision: number; key: string; data: Uint8Array;
  keepFiles?: number; maxBytes?: number; projectsRoot?: string; totalMaxBytes?: number; requireProject?: boolean; signal?: AbortSignal;
}): Promise<void> {
  const { projectDir, revision, key, data, projectsRoot } = params;
  if (!Number.isSafeInteger(revision) || revision < 0 || !new RegExp(`^rev-${revision}-bars-[a-zA-Z0-9._-]+\\.wav$`).test(key)) throw new Error('Invalid preview cache key');
  const write = () => withProjectFileLock(projectDir, async () => {
    params.signal?.throwIfAborted();
    if (params.requireProject) {
      if (!(await projectExists(projectDir))) return;
    }
    const dir = path.join(projectDir, 'cache', 'preview');
    await writeFileAtomic(path.join(dir, key), data, params.signal);
    await enforceBudget(await entries(dir), params.maxBytes ?? PREVIEW_CACHE_MAX_BYTES, params.keepFiles ?? PREVIEW_CACHE_KEEP_FILES);
    if (projectsRoot) {
      let projects;
      try { projects = await fs.readdir(projectsRoot, { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      const all: CacheEntry[] = [];
      for (const project of projects) if (project.isDirectory() && SLUG_REGEX.test(project.name)) all.push(...await entries(path.join(projectsRoot, project.name, 'cache', 'preview')));
      await enforceBudget(all, params.totalMaxBytes ?? PREVIEW_CACHE_TOTAL_MAX_BYTES);
    }
  });
  if (projectsRoot) await withProjectFileLock(projectsRoot, write, { slug: 'preview-budget' });
  else await write();
}
