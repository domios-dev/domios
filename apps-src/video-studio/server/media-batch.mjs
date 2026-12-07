import path from 'node:path';
import { HttpError, isPathInside, resolveContainedPath } from './projects.mjs';
import { importWorkspaceMedia } from './media.mjs';

export const DEFAULT_BATCH_IMPORT_CONCURRENCY = 4;
export const MAX_BATCH_IMPORT_CONCURRENCY = 8;
export const MAX_BATCH_IMPORT_PATHS = 500;

/** Runs `worker` over `items` with at most `limit` in flight; results keep input order. */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return results;
}

export function resolveBatchConcurrency(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_BATCH_IMPORT_CONCURRENCY;
  return Math.min(MAX_BATCH_IMPORT_CONCURRENCY, n);
}

async function assertInsideWorkspace(workspaceDir, sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
    throw new HttpError(400, 'Batch import paths must be non-empty strings.', 'validation_error');
  }
  if (sourcePath.includes('\0')) {
    throw new HttpError(403, 'Null byte in sourcePath', 'path_traversal');
  }
  if (path.isAbsolute(sourcePath)) {
    if (!isPathInside(workspaceDir, sourcePath)) {
      throw new HttpError(403, `sourcePath escapes workspace root: ${sourcePath}`, 'path_traversal');
    }
    return;
  }
  await resolveContainedPath(workspaceDir, sourcePath);
}

/**
 * Imports many workspace files in one request with bounded concurrency. Every path is
 * containment-checked before any copy starts; per-file failures are reported, not thrown.
 */
export async function importWorkspaceMediaBatch({
  projectStore,
  sseHub,
  slug,
  paths,
  kindHint = undefined,
  actor = { kind: 'agent' },
  maxImportBytes = undefined,
  concurrency = DEFAULT_BATCH_IMPORT_CONCURRENCY,
}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new HttpError(400, 'import-batch requires a non-empty paths array.', 'validation_error');
  }
  if (paths.length > MAX_BATCH_IMPORT_PATHS) {
    throw new HttpError(400, `import-batch accepts at most ${MAX_BATCH_IMPORT_PATHS} paths per request.`, 'validation_error');
  }
  for (const sourcePath of paths) {
    await assertInsideWorkspace(projectStore.workspaceDir, sourcePath);
  }

  const limit = resolveBatchConcurrency(concurrency);
  const results = await mapWithConcurrency(paths, limit, async (sourcePath) => {
    try {
      const res = await importWorkspaceMedia({ projectStore, sseHub, slug, sourcePath, kindHint, actor, maxImportBytes });
      return { path: sourcePath, ok: true, duplicate: Boolean(res.duplicate), asset: res.asset };
    } catch (err) {
      return {
        path: sourcePath,
        ok: false,
        status: err instanceof HttpError ? err.status : 500,
        code: err instanceof HttpError ? err.code : 'import_failed',
        error: err?.message || 'File import failed.',
      };
    }
  });

  const imported = results.filter((r) => r.ok && !r.duplicate).map((r) => r.asset);
  const duplicates = results.filter((r) => r.ok && r.duplicate).map((r) => r.asset);
  const failed = results.filter((r) => !r.ok);
  return {
    ok: failed.length === 0,
    concurrency: limit,
    imported,
    duplicates,
    failed,
    results,
    assets: results.filter((r) => r.ok).map((r) => r.asset),
  };
}
