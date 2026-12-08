import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { openSync, readSync, closeSync, writevSync, renameSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import * as path from 'node:path';
import { isPidAlive, withProjectFileLock } from '../../../../server/lock';
import { SLUG_REGEX } from '../../../../server/schemas';
import { projectExists } from '../../../../server/project-locator.mjs';
import type { LaneVoiceBuffer } from './mix';

// Change this whenever synthesis, scheduling, lane processing or the record format changes.
export const LANE_ENGINE_VERSION = 'lane-f32-1';
/** Per-project cap; only the two most recently rendered projects keep a lane cache. */
export const DEFAULT_LANE_CACHE_BYTES = 128 * 1024 * 1024;
const BLOCK = 4096;
const MAGIC = 'AUSLANE2';
const SAMPLE_BYTES = 4;
export interface CachedLane { post: LaneVoiceBuffer; raw?: LaneVoiceBuffer; voiceEnd: number }
export interface CachedLaneFile { file: string; fd?: number; frames: number; voiceEnd: number; hasRaw: boolean }
export type CachedLaneInput = CachedLane | CachedLaneFile;
export const isCachedLaneFile = (lane: CachedLaneInput): lane is CachedLaneFile => 'file' in lane;
export const laneContentHash = (value: unknown) => createHash('sha256').update(JSON.stringify([LANE_ENGINE_VERSION, value])).digest('hex');

/** Round a lane tap to Float32 in place so cached and cold renders stay byte-identical. */
export function quantizeLaneTap(buffer: LaneVoiceBuffer): void {
  for (const channel of [buffer.left, buffer.right]) for (let i = 0; i < channel.length; i++) channel[i] = Math.fround(channel[i]);
}

function nonzeroBlock(channels: Float32Array[]): boolean {
  for (const channel of channels) {
    const words = new Uint32Array(channel.buffer, channel.byteOffset, channel.length);
    for (let i = 0; i < words.length; i++) if (words[i] !== 0) return true;
  }
  return false;
}

// Sparse Float32 records hold taps already rounded by quantizeLaneTap, so no bits are lost.
export function writeStagedLaneBuffer(dir: string, laneId: string, key: string, lane: CachedLane): CachedLaneFile {
  const file = path.join(dir, filename(laneId, key));
  const channels = lane.raw ? [lane.post.left, lane.post.right, lane.raw.left, lane.raw.right] : [lane.post.left, lane.post.right];
  const frames = channels[0].length;
  if (channels.some(c => c.length !== frames)) throw new Error('Mismatched lane buffer lengths');
  const header = Buffer.alloc(20); header.write(MAGIC); header.writeUInt32LE(frames,8); header.writeUInt32LE(lane.voiceEnd,12); header.writeUInt32LE(channels.length,16);
  const fd = openSync(file, 'wx');
  try {
    let parts: Buffer[] = [header];
    const flush = () => {
      while (parts.length) {
        const bytesWritten = writevSync(fd, parts);
        if (!bytesWritten) throw new Error('Short lane cache write');
        let consumed = bytesWritten;
        while (parts.length && consumed >= parts[0].length) consumed -= parts.shift()!.length;
        if (consumed && parts.length) parts[0] = parts[0].subarray(consumed);
      }
    };
    for (let start=0; start<frames; start+=BLOCK) {
      const count = Math.min(BLOCK, frames-start);
      const block = channels.map(channel => Float32Array.from(channel.subarray(start, start+count)));
      if (!nonzeroBlock(block)) continue;
      const index = Buffer.allocUnsafe(4); index.writeUInt32LE(start); parts.push(index);
      for (const channel of block) parts.push(Buffer.from(channel.buffer,channel.byteOffset,channel.byteLength));
      if (parts.length >= 64) flush();
    }
    flush();
  } finally { closeSync(fd); }
  return { file, frames, voiceEnd:lane.voiceEnd, hasRaw:Boolean(lane.raw) };
}

const cacheDir = (projectDir: string) => path.join(projectDir, 'cache', 'lanes', LANE_ENGINE_VERSION);
function filename(laneId: string, key: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(laneId) || !/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid lane cache key');
  return `${laneId}-${key}.bin`;
}
export async function readLaneBuffer(projectDir: string, laneId: string, key: string): Promise<CachedLaneFile | undefined> {
  const file = path.join(cacheDir(projectDir), filename(laneId, key));
  let fd: number;
  try { fd = openSync(file, 'r'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, 20, 0) !== 20 || header.toString('ascii', 0, 8) !== MAGIC) { closeSync(fd); return undefined; }
    const frames = header.readUInt32LE(8), voiceEnd = header.readUInt32LE(12), count = header.readUInt32LE(16);
    if ((count !== 2 && count !== 4) || voiceEnd > frames || frames > 384000 * 3600) { closeSync(fd); return undefined; }
    // A hit refreshes the record's age so the per-project budget evicts the least recently used lanes.
    const now = new Date();
    try { utimesSync(file, now, now); } catch { /* a concurrent eviction may unlink it; the open descriptor stays readable */ }
    return { file, fd, frames, voiceEnd, hasRaw: count === 4 };
  } catch (error) { closeSync(fd); throw error; }
}

/** Release the descriptor acquired by readLaneBuffer after the render completes. */
export function releaseLaneBuffer(lane: CachedLaneFile): void {
  if (lane.fd !== undefined) { closeSync(lane.fd); delete lane.fd; }
}

export function readLaneFileSync(lane: CachedLaneFile): CachedLane {
  const channels = Array.from({ length: lane.hasRaw ? 4 : 2 }, () => new Float64Array(lane.frames));
  forEachLaneBlock(lane, (start, left, right, rawLeft, rawRight) => {
    channels[0].set(left, start); channels[1].set(right, start);
    if (rawLeft && rawRight) { channels[2].set(rawLeft, start); channels[3].set(rawRight, start); }
  });
  return { post: {left:channels[0],right:channels[1]}, ...(lane.hasRaw ? {raw:{left:channels[2],right:channels[3]}} : {}), voiceEnd:lane.voiceEnd };
}

/** Iterate sparse blocks without materializing a full cached lane. */
export function forEachLaneBlock(lane: CachedLaneFile, visit: (start: number, left: Float64Array, right: Float64Array, rawLeft?: Float64Array, rawRight?: Float64Array) => void, suppliedFd?: number): void {
  let fd: number;
  try { fd = suppliedFd ?? lane.fd ?? openSync(lane.file, 'r'); } catch (error) { throw new Error(`Lane cache read failed: ${String(error)}`); }
  const count = lane.hasRaw ? 4 : 2;
  const index = Buffer.allocUnsafe(4);
  let position = 20, next = -1;
  const read = (buffer: Buffer, offset: number, length: number, pos: number) => {
    try { return readSync(fd, buffer, offset, length, pos); }
    catch (error) { throw new Error(`Lane cache read failed: ${String(error)}`); }
  };
  const readExact = (buffer: Buffer, offset: number, length: number, pos: number) => {
    let n = 0;
    while (n < length) { const got = read(buffer, offset+n, length-n, pos+n); if (!got) throw new Error('Lane cache read failed: truncated data'); n += got; }
  };
  const advance = () => {
    const n = read(index, 0, 4, position);
    if (!n) { next = -1; return; }
    if (n !== 4) throw new Error('Lane cache read failed: truncated index');
    next = index.readUInt32LE(0); position += 4;
  };
  try {
    advance();
    for (let start=0; start<lane.frames; start += BLOCK) {
      const frames = Math.min(BLOCK, lane.frames-start);
      const arrays = Array.from({length:count}, () => new Float64Array(frames));
      if (next === start) {
        const data = Buffer.allocUnsafe(frames * SAMPLE_BYTES);
        const samples = new Float32Array(data.buffer, data.byteOffset, frames);
        for (const array of arrays) {
          readExact(data, 0, data.length, position); position += data.length;
          array.set(samples);
        }
        advance();
      } else if (next !== -1 && next < start) throw new Error('Lane cache read failed: invalid index');
      visit(start, arrays[0], arrays[1], arrays[2], arrays[3]);
    }
    if (next !== -1) throw new Error('Lane cache read failed: invalid index');
  } finally { if (suppliedFd === undefined && lane.fd === undefined) closeSync(fd); }
}

async function dirBytes(dir: string): Promise<number> {
  try { const list = await fs.readdir(dir, { withFileTypes: true }); let sum = 0; for (const e of list) { const p = path.join(dir,e.name); if (e.isDirectory()) sum += await dirBytes(p); else if(e.isFile()) sum += (await fs.stat(p)).size; } return sum; }
  catch(e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw e; }
}
export async function prepareLaneCache(projectDir: string): Promise<string | undefined> {
  return withProjectFileLock(projectDir, async () => {
    if (!(await projectExists(projectDir))) return undefined;
    const dir=cacheDir(projectDir); await fs.mkdir(dir,{recursive:true});
    return fs.mkdtemp(path.join(dir,`.stage-${process.pid}-`));
  });
}

export async function commitLaneCache(projectsRoot:string, projectDir:string, stage:string, entries:Array<{laneId:string;key:string}>, maxBytes:number, signal?:AbortSignal): Promise<void> {
  await withProjectFileLock(projectsRoot, async () => {
    await withProjectFileLock(projectDir, async () => {
      if (!(await projectExists(projectDir))) return;
      signal?.throwIfAborted();
      const dir=cacheDir(projectDir);
      // Publish without yielding so abort cannot interleave with a partially committed batch.
      for (const lane of entries) {
        const name=filename(lane.laneId,lane.key);
        try { renameSync(path.join(stage,name),path.join(dir,name)); }
        catch (error) {
          // A concurrent workspace eviction can remove the staging directory; audio is already rendered.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        for (const old of readdirSync(dir)) if (old.startsWith(`${lane.laneId}-`) && old.endsWith('.bin') && old !== name) rmSync(path.join(dir,old),{force:true});
      }
      trimProjectLaneCacheLocked(dir, new Set(entries.map(lane => filename(lane.laneId, lane.key))), maxBytes);
      await removeStaleLaneVersionsLocked(projectDir);
      const now=new Date(); utimesSync(dir,now,now);
    });
    const projects = await fs.readdir(projectsRoot, { withFileTypes: true });
    const candidates: Array<{ dir: string; bytes: number; time: number }> = [];
    for (const p of projects) if (p.isDirectory() && SLUG_REGEX.test(p.name)) {
      const dir = cacheDir(path.join(projectsRoot,p.name));
      try { const stat = await fs.stat(dir); candidates.push({ dir, bytes: await dirBytes(dir), time: stat.mtimeMs }); } catch(e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    // In-memory LRU libraries cannot coordinate persisted whole-project eviction across processes.
    candidates.sort((a,b) => b.time - a.time || a.dir.localeCompare(b.dir));
    for (let i=0; i<candidates.length; i++) { const item = candidates[i]; if (i >= 2 || item.bytes > maxBytes) await withProjectFileLock(path.dirname(path.dirname(path.dirname(item.dir))), () => evictCacheDir(item.dir)); }
  }, {slug:'lane-cache-budget'});
}

/** Keep just-committed lanes first, then the most recently used ones, within the per-project budget. */
function trimProjectLaneCacheLocked(dir: string, committed: ReadonlySet<string>, maxBytes: number): void {
  const files = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.bin')).map(entry => {
    const stat = statSync(path.join(dir, entry.name));
    return { name: entry.name, bytes: stat.size, time: stat.mtimeMs, committed: committed.has(entry.name) };
  });
  files.sort((a, b) => Number(b.committed) - Number(a.committed) || b.time - a.time || a.name.localeCompare(b.name));
  let used = 0;
  for (const file of files) {
    if (used + file.bytes <= maxBytes) used += file.bytes;
    else rmSync(path.join(dir, file.name), { force: true });
  }
}

/** Caller holds the project lock; earlier record formats can never be read again. */
async function removeStaleLaneVersionsLocked(projectDir: string): Promise<void> {
  const root = path.join(projectDir, 'cache', 'lanes');
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== LANE_ENGINE_VERSION) await evictCacheDir(path.join(root, entry.name));
  }
}

// Called with the project lock. Never remove a stage owned by a live renderer.
async function evictCacheDir(dir: string): Promise<void> {
  let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  let liveStage = false;
  for (const entry of entries) {
    const match = /^\.stage-(\d+)-/.exec(entry.name);
    if (entry.isDirectory() && match && isPidAlive(Number(match[1]))) { liveStage = true; continue; }
    await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
  }
  if (!liveStage) await fs.rmdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')) throw error;
  });
}

/** Caller holds the project lock, which serializes stage creation and deletion. */
export async function hasLiveLaneStagesLocked(projectDir: string): Promise<boolean> {
  const root = path.join(projectDir, 'cache', 'lanes');
  let versions; try { versions = await fs.readdir(root, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  for (const version of versions) if (version.isDirectory()) {
    let entries; try { entries = await fs.readdir(path.join(root, version.name), { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      const match = /^\.stage-(\d+)-/.exec(entry.name);
      if (entry.isDirectory() && match && isPidAlive(Number(match[1]))) return true;
    }
  }
  return false;
}

/** Caller holds the workspace and project locks. */
export async function pruneProjectLaneCacheLocked(projectDir: string): Promise<void> {
  const root = path.join(projectDir, 'cache', 'lanes');
  let entries; try { entries = await fs.readdir(root, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) await evictCacheDir(target);
    else await fs.rm(target, { force: true });
  }
  await fs.rmdir(root).catch((error: NodeJS.ErrnoException) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code ?? '')) throw error;
  });
}

export async function discardLaneCache(stage:string): Promise<void> {
  await fs.rm(stage,{recursive:true,force:true});
}

export async function pruneStaleLaneCaches(projectsRoot: string): Promise<void> {
  let projects; try { projects = await fs.readdir(projectsRoot, {withFileTypes:true}); } catch(e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  await withProjectFileLock(projectsRoot, async () => {
    for (const p of projects) if (p.isDirectory() && SLUG_REGEX.test(p.name)) {
      const dir = path.join(projectsRoot, p.name, 'cache', 'lanes');
      let versions; try { versions = await fs.readdir(dir, {withFileTypes:true}); } catch(e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
      for (const v of versions) if (v.isDirectory() && v.name !== LANE_ENGINE_VERSION) await withProjectFileLock(path.join(projectsRoot, p.name), () => evictCacheDir(path.join(dir, v.name)));
    }
  }, {slug:'lane-cache-budget'});
}
