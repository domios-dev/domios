import type { ApiError, Op, OpsResult, ProjectDoc, Sample, UiApi } from '../shared/contract';
import { encodeWav, isWavBytes } from '../domains/library/core/wav';

export function apiUrl(path: string): string {
  const clean = path.replace(/^\/+/, '');
  return `./api/${clean}`;
}

export function createApiError(status: number, body: unknown, fallbackMessage: string): ApiError {
  const msg =
    body && typeof body === 'object' && typeof (body as Record<string, unknown>).message === 'string'
      ? String((body as Record<string, unknown>).message)
      : body && typeof body === 'object' && typeof (body as Record<string, unknown>).error === 'string'
        ? String((body as Record<string, unknown>).error)
        : fallbackMessage;
  const err = new Error(msg) as ApiError;
  err.status = status;
  err.body = body;
  return err;
}

async function parseBody(res: Response): Promise<unknown> {
  const ct = res.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) return await res.json();
    const text = await res.text();
    return text ? { message: text } : null;
  } catch {
    return null;
  }
}

export async function apiGet<T = unknown>(path: string): Promise<T> {
  const res = await fetch(apiUrl(path), { headers: { accept: 'application/json' } });
  if (!res.ok) {
    throw createApiError(res.status, await parseBody(res), `GET ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export async function apiGetText(path: string): Promise<string> {
  const res = await fetch(apiUrl(path));
  if (!res.ok) {
    throw createApiError(res.status, await parseBody(res), `GET ${path} failed (${res.status})`);
  }
  return res.text();
}

export async function apiPost<T = unknown>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const init: RequestInit = { method: 'POST', headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl(path), init);
  if (!res.ok) {
    throw createApiError(res.status, await parseBody(res), `POST ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export async function apiPatch<T = unknown>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const init: RequestInit = { method: 'PATCH', headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(apiUrl(path), init);
  if (!res.ok) {
    throw createApiError(res.status, await parseBody(res), `PATCH ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export async function apiDelete<T = unknown>(path: string): Promise<T> {
  const res = await fetch(apiUrl(path), {
    method: 'DELETE',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) {
    throw createApiError(res.status, await parseBody(res), `DELETE ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export function createUiApi(getSlug: () => string, getRevision: () => number): UiApi {
  return {
    url: apiUrl,
    get: apiGet,
    getText: apiGetText,
    post: apiPost,
    ops(ops: Op[], opts?: { dryRun?: boolean }): Promise<OpsResult> {
      const slug = getSlug();
      return apiPost<OpsResult>(`projects/${encodeURIComponent(slug)}/ops`, {
        expectedRevision: getRevision(),
        actor: { kind: 'owner' },
        ops,
        dryRun: Boolean(opts?.dryRun),
      });
    },
  };
}

export interface ProjectSummary {
  slug: string;
  title: string;
  revision: number;
  /** Last change to the project document, ms since the epoch (newer servers). */
  updatedAt?: number;
  /** Absolute project folder on the machine running the server (newer servers). */
  dir?: string;
}

export interface StudioConfigResponse {
  ok: true;
  configPath: string;
  workspaceDir: string;
  projectsRoot: string;
  projectsDir: string;
  projectsDirPinned: boolean;
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const res = await apiGet<{ projects: ProjectSummary[] }>('projects');
  return res.projects ?? [];
}

export async function getProject(slug: string): Promise<ProjectDoc> {
  return apiGet<ProjectDoc>(`projects/${encodeURIComponent(slug)}`);
}

export async function deleteProject(slug: string): Promise<{ deleted: string }> {
  return apiDelete<{ deleted: string }>(`projects/${encodeURIComponent(slug)}`);
}

export async function getStudioConfig(): Promise<StudioConfigResponse> {
  return apiGet<StudioConfigResponse>('config');
}

export async function patchStudioConfig(patch: {
  projectsRoot: string | null;
}): Promise<StudioConfigResponse> {
  return apiPatch<StudioConfigResponse>('config', patch);
}

async function maybeDecodeToWavInBrowser(file: File): Promise<{ blob: Blob; filename: string }> {
  const arrayBuf = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuf);
  if (isWavBytes(bytes)) {
    return { blob: new Blob([bytes], { type: 'audio/wav' }), filename: file.name };
  }
  // ADR D7: In browser, decode non-WAV via Web Audio decodeAudioData and upload WAV.
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    return { blob: file, filename: file.name };
  }
  const ctx = new AudioCtx();
  try {
    const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < audioBuf.numberOfChannels; ch += 1) {
      channels.push(new Float32Array(audioBuf.getChannelData(ch)));
    }
    const wavBytes = encodeWav({ sampleRate: audioBuf.sampleRate, channels }, '24');
    const wavName = file.name.replace(/\.[^.]+$/, '') + '.wav';
    return { blob: new Blob([new Uint8Array(wavBytes)], { type: 'audio/wav' }), filename: wavName };
  } catch {
    return { blob: file, filename: file.name };
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function uploadSampleFile(
  slug: string,
  file: File,
): Promise<{ sample: Sample; revision: number; entryId: string | null; reusedMedia: boolean }> {
  const { blob, filename } = await maybeDecodeToWavInBrowser(file);
  const form = new FormData();
  form.append('file', blob, filename);
  form.append('name', file.name);
  form.append('actor', JSON.stringify({ kind: 'owner' }));

  const res = await fetch(apiUrl(`projects/${encodeURIComponent(slug)}/samples`), {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    throw createApiError(res.status, await parseBody(res), `Upload failed (${res.status})`);
  }
  return res.json();
}
