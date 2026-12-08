import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prunePreviewCaches, writePreviewCache } from './lane-cache';

describe('preview cache retention', () => {
  it('keeps newest files within both per-project and cross-project budgets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aus-cache-'));
    try {
      const a = join(root, 'a'), b = join(root, 'b');
      await mkdir(join(a, 'cache', 'preview'), { recursive: true });
      await writeFile(join(a, 'cache', 'preview', 'rev-9-bars-all.wav'), 'old!');
      await utimes(join(a, 'cache', 'preview', 'rev-9-bars-all.wav'), new Date(1), new Date(1));
      await writeFile(join(a, 'cache', 'preview', 'unrelated.txt'), 'leave');
      await writePreviewCache({ projectDir:a, projectsRoot:root, revision:1, key:'rev-1-bars-all.wav', data:new Uint8Array(4), maxBytes:4, totalMaxBytes:6 });
      expect(await readdir(join(a, 'cache', 'preview'))).toEqual(['rev-1-bars-all.wav', 'unrelated.txt']);
      await utimes(join(a, 'cache', 'preview', 'rev-1-bars-all.wav'), new Date(1), new Date(1));
      await writePreviewCache({ projectDir:b, projectsRoot:root, revision:2, key:'rev-2-bars-all.wav', data:new Uint8Array(4), maxBytes:4, totalMaxBytes:6 });
      expect(await readdir(join(a, 'cache', 'preview'))).toEqual(['unrelated.txt']);
      expect(await readFile(join(a, 'cache', 'preview', 'unrelated.txt'), 'utf8')).toBe('leave');
      expect(await readdir(join(b, 'cache', 'preview'))).toEqual(['rev-2-bars-all.wav']);
    } finally { await rm(root, { recursive:true, force:true }); }
  });
  it('keeps only the newest two previews of a project however small they are', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aus-preview-count-'));
    try {
      const a = join(root, 'a'), dir = join(a, 'cache', 'preview');
      await mkdir(dir, { recursive: true });
      for (const [index, name] of ['rev-1-bars-all.wav', 'rev-2-bars-all.wav', 'rev-3-bars-1..5.wav'].entries()) {
        await writeFile(join(dir, name), 'tiny');
        await utimes(join(dir, name), new Date(1000 * (index + 1)), new Date(1000 * (index + 1)));
      }
      await writePreviewCache({ projectDir: a, projectsRoot: root, revision: 4, key: 'rev-4-bars-all.wav', data: new Uint8Array(4) });
      expect((await readdir(dir)).sort()).toEqual(['rev-3-bars-1..5.wav', 'rev-4-bars-all.wav']);
      await writeFile(join(dir, 'rev-0-bars-all.wav'), 'tiny');
      await utimes(join(dir, 'rev-0-bars-all.wav'), new Date(1), new Date(1));
      expect(await prunePreviewCaches(root)).toEqual([join(dir, 'rev-0-bars-all.wav')]);
    } finally { await rm(root, { recursive:true, force:true }); }
  });

  it('does not recreate a removed project cache after a delayed preview', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aus-deleted-preview-'));
    try {
      const projectDir = join(root, 'gone');
      await writePreviewCache({projectDir, projectsRoot:root, revision:1, key:'rev-1-bars-all.wav', data:new Uint8Array(4), requireProject:true});
      await expect(readdir(join(projectDir, 'cache'))).rejects.toMatchObject({code:'ENOENT'});
    } finally { await rm(root, {recursive:true, force:true}); }
  });

});
