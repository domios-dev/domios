import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writePreviewCache } from './lane-cache';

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
  it('does not recreate a removed project cache after a delayed preview', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aus-deleted-preview-'));
    try {
      const projectDir = join(root, 'gone');
      await writePreviewCache({projectDir, projectsRoot:root, revision:1, key:'rev-1-bars-all.wav', data:new Uint8Array(4), requireProject:true});
      await expect(readdir(join(projectDir, 'cache'))).rejects.toMatchObject({code:'ENOENT'});
    } finally { await rm(root, {recursive:true, force:true}); }
  });

});
