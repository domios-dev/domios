import fs from 'node:fs/promises';
import path from 'node:path';
import type { StudioConfig } from '../src/shared/contract';
import { pruneRendersAndSnapshots, readPins } from '../src/domains/render/core/contract-writer';
import { readActiveRenderRevisionsLocked, withProjectFileLock } from './lock';
import { SLUG_REGEX } from './schemas';
import { projectExists } from './project-locator.mjs';
import { prunePreviewCaches } from '../src/domains/render/core/lane-cache';
import { pruneProjectLaneCacheLocked } from '../src/domains/render/core/lane-buffer-cache';

async function directoryNames(dir: string): Promise<string[]> {
  try { return (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && SLUG_REGEX.test(e.name)).map(e => e.name); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

/** Startup cleanup holds the same project lock as pins and leases. */
export async function cleanupWorkspace(config: StudioConfig, options: { dryRun?: boolean; pruneRenders?: boolean } = {}): Promise<string[]> {
  const removed: string[] = [];
  const slugs = new Set([...await directoryNames(config.projectsRoot), ...await directoryNames(config.renderRoot)]);
  for (const slug of slugs) {
    const projectDir = path.join(config.projectsRoot, slug);
    let exists = false;
    let dirExisted = true;
    try { await fs.access(projectDir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') dirExisted = false; else throw error; }
    await withProjectFileLock(projectDir, async () => {
      if (await projectExists(projectDir)) { exists = true; return; }
      const pins = await readPins(config.renderRoot, slug);
      if (pins.pins.length || (await readActiveRenderRevisionsLocked(projectDir)).length) return;
      for (const target of [path.join(config.renderRoot, slug), path.join(projectDir, 'cache')]) {
        try { await fs.access(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        removed.push(target);
        if (!options.dryRun) {
          await fs.rm(target, { recursive: true, force: true });
          console.info(`[storage] removed orphan ${target}`);
        }
      }
    }, { slug });
    if (exists && options.pruneRenders !== false) await pruneRendersAndSnapshots({ renderRoot: config.renderRoot, projectDir, slug, renderKeep: config.renderKeep, dryRun: options.dryRun });
    else if (!exists && (!options.dryRun || !dirExisted)) await fs.rmdir(projectDir).catch((error: NodeJS.ErrnoException) => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')) throw error; });
  }
  return removed;
}

async function directoryBytes(dir: string): Promise<number> {
  let list;
  try { list = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  let total = 0;
  for (const entry of list) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(file);
    else if (entry.isFile()) {
      try { total += (await fs.stat(file)).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  return total;
}

export async function storageReport(config: StudioConfig) {
  const slugs = new Set([...await directoryNames(config.projectsRoot), ...await directoryNames(config.renderRoot)]);
  const projects = [];
  for (const slug of [...slugs].sort()) {
    const proj = path.join(config.projectsRoot, slug);
    const rendersPath = path.join(config.renderRoot, slug);
    const renderBytes = await directoryBytes(rendersPath);
    let stems = 0, renderAnalysis = 0;
    for (const revision of await directoryNames(rendersPath)) {
      if (/^\d+$/.test(revision)) {
        stems += await directoryBytes(path.join(rendersPath, revision, 'stems'));
        renderAnalysis += await directoryBytes(path.join(rendersPath, revision, 'analysis'));
      }
    }
    const [previews, lanes, analysis, media] = await Promise.all([
      directoryBytes(path.join(proj, 'cache', 'preview')),
      directoryBytes(path.join(proj, 'cache', 'lanes')),
      directoryBytes(path.join(proj, 'cache', 'analysis')),
      directoryBytes(path.join(proj, 'media')),
    ]);
    projects.push({ slug, renders: renderBytes - stems - renderAnalysis, stems, previews, lanes, analysis:analysis + renderAnalysis, media });
  }
  return { projects };
}

export async function pruneStorage(config: StudioConfig, dryRun: boolean) {
  const projects = [];
  for (const slug of await directoryNames(config.projectsRoot)) {
    const projectDir = path.join(config.projectsRoot, slug);
    if (!(await projectExists(projectDir))) continue;
    const result = await pruneRendersAndSnapshots({ renderRoot: config.renderRoot, projectDir, slug, renderKeep: config.renderKeep, dryRun });
    projects.push({ slug, ...result });
  }
  const orphans = await cleanupWorkspace(config, { dryRun, pruneRenders: false });
  const previews = await prunePreviewCaches(config.projectsRoot, dryRun);
  const lanes: string[] = [];
  await withProjectFileLock(config.projectsRoot, async () => {
    for (const slug of await directoryNames(config.projectsRoot)) {
      const projectDir = path.join(config.projectsRoot, slug);
      await withProjectFileLock(projectDir, async () => {
        const dir = path.join(projectDir, 'cache', 'lanes');
        try { await fs.access(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
        lanes.push(dir);
        if (!dryRun) await pruneProjectLaneCacheLocked(projectDir);
      }, { slug });
    }
  }, { slug: 'lane-cache-budget' });
  return { dryRun, projects, previews, lanes, orphans };
}
