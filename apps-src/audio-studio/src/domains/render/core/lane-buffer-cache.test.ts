import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withProjectFileLock } from '../../../../server/lock';
import { LANE_ENGINE_VERSION, readLaneBuffer, readLaneFileSync, releaseLaneBuffer, prepareLaneCache, commitLaneCache, discardLaneCache, writeStagedLaneBuffer } from './lane-buffer-cache';

it('stores sparse blocks without losing float bits and evicts whole projects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aus-lane-cache-'));
  try {
    const left = new Float64Array(12288), right = new Float64Array(12288);
    left[1] = -0; right[5000] = 0.125;
    const value = { post: {left, right}, voiceEnd: 12288 };
    const key = 'a'.repeat(64);
    for (const slug of ['a','b','c']) {
      const dir = join(root, slug); await mkdir(dir, {recursive:true}); await writeFile(join(dir,'head.json'), '{}');
      const stage=(await prepareLaneCache(dir))!;
      writeStagedLaneBuffer(stage,'lane1',key,value);
      await commitLaneCache(root,dir,stage,[{laneId:'lane1',key}],10_000_000);
      await discardLaneCache(stage);
      if (slug === 'a') await utimes(join(dir,'cache','lanes',LANE_ENGINE_VERSION), new Date(1), new Date(1));
    }
    await expect(stat(join(root,'a','cache','lanes',LANE_ENGINE_VERSION))).rejects.toMatchObject({code:'ENOENT'});
    const cached = (await readLaneBuffer(join(root,'c'), 'lane1', key))!;
    const decoded = readLaneFileSync(cached);
    releaseLaneBuffer(cached);
    expect(Buffer.from(decoded.post.left.buffer)).toEqual(Buffer.from(left.buffer));
    expect(Buffer.from(decoded.post.right.buffer)).toEqual(Buffer.from(right.buffer));
    expect((await readFile(join(root,'c','cache','lanes',LANE_ENGINE_VERSION,`lane1-${key}.bin`))).length).toBeLessThan(20 + left.byteLength + right.byteLength + 16);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it('tolerates eviction of a staging directory before publication', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aus-lane-race-'));
  try {
    const dir=join(root,'demo'); await mkdir(dir,{recursive:true}); await writeFile(join(dir,'head.json'),'{}');
    const stage=(await prepareLaneCache(dir))!;
    const key='b'.repeat(64), samples=new Float64Array(64);
    writeStagedLaneBuffer(stage,'lane1',key,{post:{left:samples,right:samples.slice()},voiceEnd:64});
    await rm(stage,{recursive:true,force:true});
    await expect(commitLaneCache(root,dir,stage,[{laneId:'lane1',key}],100_000)).resolves.toBeUndefined();
  } finally { await rm(root,{recursive:true,force:true}); }
});

it('does not publish a staged lane when aborted while waiting for the project lock', async () => {
  const root=await mkdtemp(join(tmpdir(),'aus-lane-abort-'));
  try {
    const dir=join(root,'demo'); await mkdir(dir,{recursive:true}); await writeFile(join(dir,'head.json'),'{}');
    const stage=(await prepareLaneCache(dir))!, key='c'.repeat(64), samples=new Float64Array(64);
    writeStagedLaneBuffer(stage,'lane1',key,{post:{left:samples,right:samples.slice()},voiceEnd:64});
    let release!:()=>void, entered!:()=>void;
    const ready=new Promise<void>(r=>{entered=r;}), gate=new Promise<void>(r=>{release=r;});
    const held=withProjectFileLock(dir,async()=>{entered();await gate;});
    await ready;
    const controller=new AbortController();
    const commit=commitLaneCache(root,dir,stage,[{laneId:'lane1',key}],100_000,controller.signal);
    controller.abort(new Error('superseded')); release();
    await expect(commit).rejects.toThrow('superseded');
    await held;
    expect(await readLaneBuffer(dir,'lane1',key)).toBeUndefined();
    await discardLaneCache(stage);
  } finally { await rm(root,{recursive:true,force:true}); }
});

it('keeps an acquired lane readable while another render evicts its project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aus-lane-lease-'));
  try {
    const key = 'd'.repeat(64), samples = new Float64Array([0.25, -0.5]);
    const dirs = ['a', 'b', 'c'].map(slug => join(root, slug));
    for (const dir of dirs) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'head.json'), '{}'); }
    const first = (await prepareLaneCache(dirs[0]))!;
    writeStagedLaneBuffer(first, 'lane1', key, { post: { left: samples, right: samples }, voiceEnd: 2 });
    await commitLaneCache(root, dirs[0], first, [{ laneId: 'lane1', key }], 100_000);
    await discardLaneCache(first);
    const acquired = (await readLaneBuffer(dirs[0], 'lane1', key))!;
    await utimes(join(dirs[0], 'cache', 'lanes', LANE_ENGINE_VERSION), new Date(1), new Date(1));
    for (const dir of dirs.slice(1)) {
      const stage = (await prepareLaneCache(dir))!;
      writeStagedLaneBuffer(stage, 'lane1', key, { post: { left: samples, right: samples }, voiceEnd: 2 });
      await commitLaneCache(root, dir, stage, [{ laneId: 'lane1', key }], 100_000);
      await discardLaneCache(stage);
    }
    expect(readLaneFileSync(acquired).post.left).toEqual(samples);
    releaseLaneBuffer(acquired);
    expect(await readLaneBuffer(dirs[0], 'lane1', key)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});


it('preserves an active staging directory during another project eviction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aus-lane-stage-'));
  try {
    const dirs = ['a', 'b', 'c'].map(slug => join(root, slug));
    for (const dir of dirs) { await mkdir(dir, {recursive:true}); await writeFile(join(dir,'head.json'), '{}'); }
    const active = (await prepareLaneCache(dirs[0]))!;
    await writeFile(join(active, 'in-progress'), 'audio');
    await utimes(join(dirs[0], 'cache', 'lanes', LANE_ENGINE_VERSION), new Date(1), new Date(1));
    for (const dir of dirs.slice(1)) {
      const stage = (await prepareLaneCache(dir))!;
      await commitLaneCache(root, dir, stage, [], 100_000);
      await discardLaneCache(stage);
    }
    expect(await readFile(join(active, 'in-progress'), 'utf8')).toBe('audio');
    await discardLaneCache(active);
  } finally { await rm(root,{recursive:true,force:true}); }
});
