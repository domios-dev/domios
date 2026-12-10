import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStudioApp } from './index.mjs';

// Settings → Projects folder (`project.root`) decides where the studio keeps projects,
// unless the studio was started with an explicit folder.
describe('projects folder from settings', () => {
  let tempRoot;
  let savedEnv;

  beforeEach(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-projects-folder-'));
    savedEnv = process.env.VIDEO_STUDIO_PROJECTS_DIR;
    delete process.env.VIDEO_STUDIO_PROJECTS_DIR;
  });

  afterEach(async () => {
    if (savedEnv === undefined) delete process.env.VIDEO_STUDIO_PROJECTS_DIR;
    else process.env.VIDEO_STUDIO_PROJECTS_DIR = savedEnv;
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const projectSlugs = async (app) => (await (await app.request('/api/projects')).json()).projects.map((p) => p.slug);

  it('moves the project list to the folder Settings names, and reports it without creating it', async () => {
    const workspaceDir = path.join(tempRoot, 'data');
    const promoDir = path.join(tempRoot, 'promo-projects');
    const { app } = createStudioApp({ workspaceDir });

    const created = await app.request('/api/projects', { method: 'POST', ...json({ slug: 'default-folder-cut', title: 'Default Folder Cut' }) });
    expect(created.status).toBe(201);
    expect(await projectSlugs(app)).toEqual(['default-folder-cut']);

    const patched = await (await app.request('/api/config', { method: 'PATCH', ...json({ project: { root: promoDir } }) })).json();
    expect(patched).toMatchObject({ projectsDir: promoDir, projectsDirPinned: false });
    await expect(fsp.stat(promoDir)).rejects.toThrow();

    expect(await projectSlugs(app)).toEqual([]);
    await app.request('/api/projects', { method: 'POST', ...json({ slug: 'promo-cut', title: 'Promo Cut' }) });
    expect(await fsp.readdir(promoDir)).toEqual(['promo-cut']);
    expect(await projectSlugs(app)).toEqual(['promo-cut']);

    // A relative folder starts in the studio's data folder; going back shows the first project again.
    await app.request('/api/config', { method: 'PATCH', ...json({ project: { root: './projects' } }) });
    const config = await (await app.request('/api/config')).json();
    expect(config.projectsDir).toBe(path.join(workspaceDir, 'projects'));
    expect(await projectSlugs(app)).toEqual(['default-folder-cut']);
  });

  it('keeps a folder given at start-up, whatever Settings says', async () => {
    const pinnedDir = path.join(tempRoot, 'pinned');
    const { app } = createStudioApp({ workspaceDir: path.join(tempRoot, 'data'), projectsDir: pinnedDir });

    const patched = await (
      await app.request('/api/config', { method: 'PATCH', ...json({ project: { root: path.join(tempRoot, 'elsewhere') } }) })
    ).json();
    expect(patched).toMatchObject({ projectsDir: pinnedDir, projectsDirPinned: true });
  });
});
