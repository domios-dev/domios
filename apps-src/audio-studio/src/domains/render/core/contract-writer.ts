import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { readActiveRenderRevisionsLocked, withProjectFileLock } from '../../../../server/lock';
import type { ProjectDoc, RenderManifest } from '../../../shared/contract';
import type { MixKernelInput, RenderOutput, RenderProgress } from './mix';
import { isCachedLaneFile } from './lane-buffer-cache';
import type { BitDepth } from './wav';
import { contractStemBytes } from './stem-artifact';

export interface RenderManifestV11 extends RenderManifest {
  prePeakDbfs?: number;
  stemsPoint?: 'post-lane-pre-master';
}

export interface SaveEntry {
  revision: number;
  savedAt: string;
  by: string;
}

export interface PinEntry {
  revision: number;
  by: string;
  note?: string;
}

export interface PinsFile {
  pins: PinEntry[];
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function toPosixRelative(root: string, fullPath: string): string {
  return path.relative(root, fullPath).split(path.sep).join('/');
}

async function renameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt === maxAttempts) {
        try {
          await fs.unlink(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
      await new Promise((r) => setTimeout(r, attempt * 5));
    }
  }
}

/**
 * Atomic file write: write full content to a sibling `.tmp` file, flush to disk,
 * then rename into place so readers never observe partial or truncated bytes.
 */
export async function writeFileAtomic(targetPath: string, data: Uint8Array | string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const nonce = randomBytes(6).toString('hex');
  const tmpPath = `${targetPath}.${process.pid}.${nonce}.tmp`;
  const handle = await fs.open(tmpPath, 'w');
  try {
    if (typeof data === 'string') {
      await handle.writeFile(data, 'utf8');
    } else {
      await handle.writeFile(data);
    }
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  await handle.close();
  try {
    signal?.throwIfAborted();
    await renameWithRetry(tmpPath, targetPath);
    if (signal?.aborted) {
      await fs.unlink(targetPath).catch(() => {});
      signal.throwIfAborted();
    }
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

// ---------- snapshots & saves.json ----------

export function snapshotPath(projectDir: string, revision: number): string {
  return path.join(projectDir, 'revisions', `${revision}.json`);
}

export function savesFilePath(projectDir: string): string {
  return path.join(projectDir, 'saves.json');
}

export async function writeSavedSnapshot(
  projectDir: string,
  doc: ProjectDoc,
  by: string,
  nowMs: number = Date.now(),
): Promise<SaveEntry> {
  return withProjectFileLock(
    projectDir,
    async () => {
      const snapFile = snapshotPath(projectDir, doc.revision);
      await writeFileAtomic(snapFile, JSON.stringify(doc, null, 2) + '\n');

      const entry: SaveEntry = {
        revision: doc.revision,
        savedAt: new Date(nowMs).toISOString(),
        by,
      };
      const existing = await readSaves(projectDir);
      existing.push(entry);
      await writeFileAtomic(savesFilePath(projectDir), JSON.stringify(existing, null, 2) + '\n');
      return entry;
    },
    { slug: doc.slug },
  );
}

export async function readSavedSnapshot(projectDir: string, revision: number): Promise<ProjectDoc | null> {
  try {
    const raw = await fs.readFile(snapshotPath(projectDir, revision), 'utf8');
    return JSON.parse(raw) as ProjectDoc;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function readSaves(projectDir: string): Promise<SaveEntry[]> {
  try {
    const raw = await fs.readFile(savesFilePath(projectDir), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SaveEntry[]) : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
}

export async function getLastSavedRevision(projectDir: string): Promise<number | null> {
  const saves = await readSaves(projectDir);
  if (saves.length === 0) return null;
  let maxRev = saves[0].revision;
  for (let i = 1; i < saves.length; i++) {
    if (saves[i].revision > maxRev) maxRev = saves[i].revision;
  }
  return maxRev;
}

// ---------- render contract files (CONTRACT §7.2) ----------

export function projectRenderDir(renderRoot: string, slug: string): string {
  return path.join(renderRoot, slug);
}

export function revisionRenderDir(renderRoot: string, slug: string, revision: number): string {
  return path.join(renderRoot, slug, String(revision));
}

export function latestManifestPath(renderRoot: string, slug: string): string {
  return path.join(renderRoot, slug, 'latest.json');
}

export function pinsFilePath(renderRoot: string, slug: string): string {
  return path.join(renderRoot, slug, 'pins.json');
}

export async function readLatestManifest(renderRoot: string, slug: string): Promise<RenderManifestV11 | null> {
  try {
    const raw = await fs.readFile(latestManifestPath(renderRoot, slug), 'utf8');
    return JSON.parse(raw) as RenderManifestV11;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function readPins(renderRoot: string, slug: string): Promise<PinsFile> {
  try {
    const raw = await fs.readFile(pinsFilePath(renderRoot, slug), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PinsFile>;
    if (!Array.isArray(parsed?.pins) || parsed.pins.some((pin) => !pin || !Number.isInteger(pin.revision) || pin.revision < 0 || typeof pin.by !== 'string')) {
      throw new Error('Invalid render pins file');
    }
    return { pins: parsed.pins };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { pins: [] };
    throw err;
  }
}

export async function addPin(
  renderRoot: string,
  slug: string,
  entry: PinEntry,
): Promise<PinsFile> {
  const current = await readPins(renderRoot, slug);
  const idx = current.pins.findIndex((p) => p.revision === entry.revision && p.by === entry.by);
  const clean: PinEntry = entry.note !== undefined
    ? { revision: entry.revision, by: entry.by, note: entry.note }
    : { revision: entry.revision, by: entry.by };
  if (idx >= 0) {
    current.pins[idx] = clean;
  } else {
    current.pins.push(clean);
  }
  current.pins.sort((a, b) => a.revision - b.revision || a.by.localeCompare(b.by));
  await writeFileAtomic(pinsFilePath(renderRoot, slug), JSON.stringify(current, null, 2) + '\n');
  return current;
}

export async function removePin(
  renderRoot: string,
  slug: string,
  revision: number,
  by?: string,
): Promise<PinsFile> {
  const current = await readPins(renderRoot, slug);
  current.pins = current.pins.filter((p) =>
    by !== undefined ? !(p.revision === revision && p.by === by) : p.revision !== revision,
  );
  await writeFileAtomic(pinsFilePath(renderRoot, slug), JSON.stringify(current, null, 2) + '\n');
  return current;
}

export interface WriteContractRenderParams {
  renderRoot: string;
  projectDir?: string;
  slug: string;
  revision: number;
  sampleRate: number;
  bitDepth: BitDepth;
  output: RenderOutput;
  nowMs?: number;
  /** Called while holding the project lock, immediately before publishing latest.json. */
  mayPublish?: () => Promise<boolean>;
  /** Test hook after artifacts are written and before the publication lock is acquired. */
  beforePublish?: () => Promise<void>;
}

export class RenderSupersededError extends Error {}

/**
 * Write render contract artifacts in strict CONTRACT §7.2 order:
 * 1. `mix.wav` (temp + rename)
 * 2. `stems/<stem>.wav` (temp + rename each)
 * 3. `render.json` (temp + rename)
 * 4. `latest.json` (temp + rename, LAST)
 */
export async function writeContractRender(params: WriteContractRenderParams): Promise<RenderManifestV11> {
  const { renderRoot, projectDir, slug, revision, sampleRate, bitDepth, output, nowMs = Date.now(), mayPublish, beforePublish } = params;
  const revDir = revisionRenderDir(renderRoot, slug, revision);
  const root = projectRenderDir(renderRoot, slug);
  await fs.mkdir(root, { recursive: true });
  const staging = await fs.mkdtemp(path.join(root, `.render-${revision}-`));
  try {
    await writeFileAtomic(path.join(staging, 'mix.wav'), output.mix);
    const mixSha=sha256Hex(output.mix);
    const stemEntries = await writeStems(renderRoot, path.join(staging, 'stems'), output, path.join(revDir, 'stems'));
    if (output.telemetrySeries) await writeFileAtomic(path.join(staging, 'telemetry.json'),
      new TextEncoder().encode(JSON.stringify({ schema:'aus.telemetry/1', sha256:mixSha, ...output.telemetrySeries })));

    const manifest: RenderManifestV11 = {
      schema: 'aus.render/1', project: slug, revision,
      path: toPosixRelative(renderRoot, path.join(revDir, 'mix.wav')),
      durationSec: Math.round(output.durationSec * 1000000) / 1000000,
      sampleRate, bitDepth, loudnessLufs: output.loudnessLufs, peakDbfs: output.peakDbfs,
      prePeakDbfs: output.prePeakDbfs ?? output.peakDbfs,
      stemsPoint: output.stemsPoint ?? 'post-lane-pre-master', stems: stemEntries,
      renderedAt: new Date(nowMs).toISOString(), sha256: mixSha,
      ...(output.laneCache ? { laneCache: output.laneCache } : {}),
    };
    const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
    await writeFileAtomic(path.join(staging, 'render.json'), manifestJson);
    await beforePublish?.();
    const lockDir = projectDir ?? root;
    return await withProjectFileLock(lockDir, async () => {
      if (mayPublish && !(await mayPublish())) throw new RenderSupersededError('Autosave render superseded by newer edits');
      // A revision is immutable once published. This check and the directory
      // rename share the pin/prune lock, including across backend processes.
      let published = manifest;
      try {
        published = JSON.parse(await fs.readFile(path.join(revDir, 'render.json'), 'utf8')) as RenderManifestV11;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await fs.rename(staging, revDir);
      }
      const existingLatest = await readLatestManifest(renderRoot, slug);
      if (!existingLatest || revision >= existingLatest.revision) {
        await writeFileAtomic(latestManifestPath(renderRoot, slug), JSON.stringify(published, null, 2) + '\n');
      }
      return published;
    }, { slug });
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function writeStems(renderRoot: string, stemsDir: string, output: RenderOutput, finalStemsDir = stemsDir): Promise<RenderManifest['stems']> {
  const entries: RenderManifest['stems'] = [];
  const stems = output.stagedStems ?? output.stems.map(stem=>({name:stem.name,lane:stem.lane,wav:stem.wav}));
  for (const stem of stems) {
    const stemFullPath = path.join(stemsDir, `${stem.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.wav`);
    if ('wav' in stem) {
      const bytes=contractStemBytes(stem.wav);
      if (bytes) await writeFileAtomic(stemFullPath,bytes);
      entries.push({name:stem.name,lane:stem.lane,path:bytes ? toPosixRelative(renderRoot,path.join(finalStemsDir,path.basename(stemFullPath))) : '',...(!bytes ? {silent:true} : {})});
    } else {
      if (stem.file) { await fs.mkdir(stemsDir,{recursive:true}); await fs.rename(stem.file,stemFullPath); }
      entries.push({name:stem.name,lane:stem.lane,path:stem.file ? toPosixRelative(renderRoot,path.join(finalStemsDir,path.basename(stemFullPath))) : '',...(stem.silent ? {silent:true} : {})});
    }
  }
  return entries;
}

/** Materialize missing stems without altering the immutable mix. */
export async function writeContractStems(params: { renderRoot: string; projectDir: string; slug: string; revision: number; output: RenderOutput }): Promise<RenderManifestV11> {
  const { renderRoot, projectDir, slug, revision, output } = params;
  return withProjectFileLock(projectDir, async () => {
    const revDir = revisionRenderDir(renderRoot, slug, revision);
    const manifest = JSON.parse(await fs.readFile(path.join(revDir, 'render.json'), 'utf8')) as RenderManifestV11;
    if (manifest.stems.length) return manifest;
    const pins = await readPins(renderRoot, slug);
    if (pins.pins.some(pin => pin.revision === revision)) throw new Error('Cannot modify a pinned render');
    manifest.stems = await writeStems(renderRoot, path.join(revDir, 'stems'), output);
    const json = JSON.stringify(manifest, null, 2) + '\n';
    await writeFileAtomic(path.join(revDir, 'render.json'), json);
    const latest = await readLatestManifest(renderRoot, slug);
    if (latest?.revision === revision) await writeFileAtomic(latestManifestPath(renderRoot, slug), json);
    return manifest;
  }, { slug });
}

// ---------- retention / pruning (CONTRACT §7.3) ----------

export interface PruneResult {
  keptRevisions: number[];
  prunedRenderRevisions: number[];
  prunedSnapshotRevisions: number[];
  /** Kept revisions whose stems were removed; `render.ensureStems` rebuilds them on demand. */
  strippedStemRevisions: number[];
}

/**
 * Keep the newest `renderKeep` unpinned rendered revisions, every pinned revision, and
 * the revision `latest.json` points at. Remove older render directories AND
 * matching `revisions/<N>.json` snapshots. Stems stay only on the latest, pinned,
 * protected and actively rendering revisions.
 */
export async function pruneRendersAndSnapshots(params: {
  renderRoot: string;
  projectDir: string;
  slug: string;
  renderKeep: number;
  protectedRevisions?: Iterable<number>;
  dryRun?: boolean;
}): Promise<PruneResult> {
  const { renderRoot, projectDir, slug, renderKeep } = params;
  const protectedRevisions = [...(params.protectedRevisions ?? [])];
  return withProjectFileLock(
    projectDir,
    async () => {
      const projRenderDir = projectRenderDir(renderRoot, slug);

      // Discover rendered numeric revision directories
      const renderedRevs: number[] = [];
      try {
        const entries = await fs.readdir(projRenderDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && /^\d+$/.test(entry.name)) {
            renderedRevs.push(Number(entry.name));
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      renderedRevs.sort((a, b) => b - a); // descending (newest first)

      const keepSet = new Set<number>();
      const pins = await readPins(renderRoot, slug);
      const pinned = new Set(pins.pins.map((pin) => pin.revision));
      for (const revision of pinned) keepSet.add(revision);
      const unpinned = renderedRevs.filter((revision) => !pinned.has(revision));
      for (const revision of unpinned.slice(0, Math.max(0, renderKeep))) keepSet.add(revision);

      const latest = await readLatestManifest(renderRoot, slug);
      if (latest) {
        keepSet.add(latest.revision);
      }

      for (const rev of protectedRevisions) {
        keepSet.add(rev);
      }

      // Never remove a revision currently being rendered by another backend process.
      const crossProcessActive = await readActiveRenderRevisionsLocked(projectDir);
      for (const rev of crossProcessActive) {
        keepSet.add(rev);
      }

      const prunedRenderRevisions: number[] = [];
      const prunedSnapshotRevisions: number[] = [];

      for (const rev of renderedRevs) {
        if (!keepSet.has(rev)) {
          if (!params.dryRun) await fs.rm(revisionRenderDir(renderRoot, slug, rev), { recursive: true, force: true });
          prunedRenderRevisions.push(rev);
          const snap = snapshotPath(projectDir, rev);
          try {
            if (!params.dryRun) await fs.rm(snap, { force: true });
            prunedSnapshotRevisions.push(rev);
          } catch {
            // ignore if already absent
          }
        }
      }

      // Also prune any saved snapshot <= latest.revision that is no longer kept
      // (e.g. skipped by coalescing) while never touching snapshots newer than latest
      const revisionsDir = path.join(projectDir, 'revisions');
      const maxRendered = latest ? latest.revision : (renderedRevs[0] ?? -1);
      try {
        const snapEntries = await fs.readdir(revisionsDir, { withFileTypes: true });
        for (const entry of snapEntries) {
          if (!entry.isFile()) continue;
          const m = /^(\d+)\.json$/.exec(entry.name);
          if (!m) continue;
          const rev = Number(m[1]);
          if (rev <= maxRendered && !keepSet.has(rev) && !prunedSnapshotRevisions.includes(rev)) {
            if (!params.dryRun) await fs.rm(path.join(revisionsDir, entry.name), { force: true });
            prunedSnapshotRevisions.push(rev);
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      const stemKeepers = new Set<number>([...pinned, ...protectedRevisions, ...crossProcessActive, latest?.revision ?? renderedRevs[0] ?? -1]);
      const strippedStemRevisions: number[] = [];
      for (const rev of renderedRevs) {
        if (!keepSet.has(rev) || stemKeepers.has(rev)) continue;
        const revDir = revisionRenderDir(renderRoot, slug, rev);
        let manifest: RenderManifestV11;
        try { manifest = JSON.parse(await fs.readFile(path.join(revDir, 'render.json'), 'utf8')) as RenderManifestV11; }
        catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue; throw err; }
        if (manifest.stems.length === 0) continue;
        strippedStemRevisions.push(rev);
        if (params.dryRun) continue;
        // Publish the stemless manifest first so no reader resolves a stem path that is about to vanish.
        await writeFileAtomic(path.join(revDir, 'render.json'), JSON.stringify({ ...manifest, stems: [] }, null, 2) + '\n');
        await fs.rm(path.join(revDir, 'stems'), { recursive: true, force: true });
      }

      return {
        keptRevisions: Array.from(keepSet).sort((a, b) => a - b),
        prunedRenderRevisions: prunedRenderRevisions.sort((a, b) => a - b),
        prunedSnapshotRevisions: prunedSnapshotRevisions.sort((a, b) => a - b),
        strippedStemRevisions: strippedStemRevisions.sort((a, b) => a - b),
      };
    },
    { slug },
  );
}

// ---------- worker_threads runner ----------

/**
 * Execute the exact same `mixRenderedLanes` + `encodeWav` + `measureLoudness`
 * functions inside a dedicated `node:worker_threads` Worker so rendering stays
 * off the HTTP server event loop while producing bit-for-bit identical WAVs.
 */
export function runMixKernelInWorker(input: MixKernelInput, signal?: AbortSignal, onProgress?: (progress: RenderProgress) => void): Promise<RenderOutput> {
  signal?.throwIfAborted();
  const sourceMode = import.meta.url.endsWith('.ts');
  const workerUrl = new URL(sourceMode ? './mix-worker.ts' : './mix-worker.mjs', import.meta.url);
  // Node 22 does not apply the tsx loader to a TypeScript worker entry itself.
  // Bootstrap it as an ordinary module and let tsx import the source entry.
  const entry = sourceMode
    ? new URL(`data:text/javascript,${encodeURIComponent(`import { tsImport } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}; await tsImport(${JSON.stringify(workerUrl.href)}, ${JSON.stringify(import.meta.url)});`)}`)
    : workerUrl;
  return new Promise<RenderOutput>((resolve, reject) => {
    // Voice buffers are consumed by the kernel. Transfer their backing stores
    // instead of cloning whole-song arrays on the server's event loop. PCM may
    // be shared with callers, so never detach a backing store aliased by PCM.
    const pcmBuffers = new Set<ArrayBufferLike>();
    for (const pcm of Object.values(input.pcmData)) {
      for (const channel of pcm.channels) pcmBuffers.add(channel.buffer);
    }
    const transfers = new Set<ArrayBuffer>();
    for (const lane of Object.values(input.laneVoiceBuffers)) {
      for (const channel of [lane.left, lane.right]) {
        if (channel.buffer instanceof ArrayBuffer && !pcmBuffers.has(channel.buffer)) transfers.add(channel.buffer);
      }
    }
    for (const lane of Object.values(input.cachedLanes ?? {})) {
      if (isCachedLaneFile(lane)) continue;
      for (const channel of [lane.post.left, lane.post.right, lane.raw?.left, lane.raw?.right]) {
        if (channel?.buffer instanceof ArrayBuffer && !pcmBuffers.has(channel.buffer)) transfers.add(channel.buffer);
      }
    }
    for (const lane of Object.values(input.preparedLanes ?? {})) {
      for (const channel of [lane.raw.left, lane.raw.right, lane.postInsert.left, lane.postInsert.right]) {
        if (channel.buffer instanceof ArrayBuffer && !pcmBuffers.has(channel.buffer)) transfers.add(channel.buffer);
      }
    }
    const worker = new Worker(entry, { workerData: { ...input, reportProgress: Boolean(onProgress) }, transferList: [...transfers] });
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      void worker.terminate().then(() => reject(signal?.reason ?? new Error('Render aborted')), reject);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    worker.on('message', (msg: { ok?: boolean; result?: RenderOutput; error?: string; progress?: RenderProgress }) => {
      if (settled) return;
      if (msg.progress) { onProgress?.(msg.progress); return; }
      settled = true;
      signal?.removeEventListener('abort', abort);
      void worker.terminate();
      if (msg.ok && msg.result) {
        resolve(msg.result);
      } else {
        reject(new Error(msg.error ?? 'Render worker failed'));
      }
    });

    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      reject(err);
    });

    worker.on('exit', (code) => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', abort);
        reject(new Error(`Render worker exited unexpectedly with code ${code}`));
      }
    });
  });
}
