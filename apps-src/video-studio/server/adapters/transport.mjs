import crypto from 'node:crypto';
import path from 'node:path';
import {
  HttpError,
  SourceTransportKindSchema,
  SourceTransportSchema,
  formatSourceTransportLine,
} from '../projects.mjs';
import { assertSafeOutboundUrl, redactSecrets } from '../config.mjs';
import { createLocalProcessTransport } from './local-process-transport.mjs';

const VALID_JOB_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VALID_MESH_PEER_RE = /^[a-zA-Z0-9._-]+$/;

export function assertValidJobId(jobId) {
  if (
    typeof jobId !== 'string' ||
    !VALID_JOB_ID_RE.test(jobId) ||
    jobId === '.' ||
    jobId === '..' ||
    jobId.includes('..') ||
    jobId.includes('/') ||
    jobId.includes('\\')
  ) {
    throw new HttpError(400, `Invalid jobId '${String(jobId || '')}'`, 'invalid_job_id');
  }
  return jobId;
}

/**
 * Unified GenerationTransport architecture (M8).
 *
 * One interface across all 4 pluggable transports with zero special cases:
 *   - kind: 'local' | 'http' | 'mesh' | 'handle'
 *   - submit(job)
 *   - poll(jobId, context?)
 *   - cancel(jobId, context?)
 *   - pushHandleEvent(event)
 *   - describeSource()  -> exact formatted "Via ..." provenance line
 *   - getSourceTransport() -> structured SourceTransport object
 */

export function isUnreachableError(err) {
  if (!err) return false;
  const code = err.code || err.cause?.code || '';
  const msg = String(err.message || '');
  return (
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ENOTFOUND',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(code) || /fetch failed|network|timeout|aborted|unreachable/i.test(msg)
  );
}

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export function joinEndpoint(base, suffix) {
  const cleanBase = normalizeBaseUrl(base);
  const baseUrl = new URL(assertSafeOutboundUrl(cleanBase));
  if (!suffix) return baseUrl.toString().replace(/\/+$/, '');
  const rawSuffix = String(suffix).trim();
  if (
    /^https?:\/\//i.test(rawSuffix) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSuffix) ||
    rawSuffix.startsWith('//')
  ) {
    throw new HttpError(400, 'Endpoint suffix must be a relative path, not an absolute URL', 'invalid_endpoint');
  }
  if (
    rawSuffix.includes('\\') ||
    rawSuffix.includes('\0') ||
    /(^|\/)(\.\.|%2e%2e|\.%2e|%2e\.)(\/|$)/i.test(rawSuffix)
  ) {
    throw new HttpError(403, 'Endpoint suffix cannot contain path traversal segments', 'path_traversal');
  }
  const normalizedBasePath = baseUrl.pathname.replace(/\/+$/, '');
  const normalizedSuffix = rawSuffix.startsWith('/') ? rawSuffix : `/${rawSuffix}`;
  const resolved = new URL(`${normalizedBasePath}${normalizedSuffix}`, `${baseUrl.origin}/`);
  if (resolved.origin !== baseUrl.origin) {
    throw new HttpError(403, 'Resolved endpoint escaped base origin', 'unsafe_url');
  }
  return assertSafeOutboundUrl(resolved.toString());
}

export function parseMeshUrl(rawAddress) {
  const raw = String(rawAddress || '').trim();
  const match = raw.match(/^mesh:\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/i);
  if (!match) return null;
  let peer;
  try {
    peer = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!VALID_MESH_PEER_RE.test(peer) || peer === '.' || peer === '..' || peer.includes('..')) {
    return null;
  }
  const rawPathname = match[2] || '';
  if (rawPathname) {
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(rawPathname);
    } catch {
      return null;
    }
    if (decodedPath.includes('\\') || decodedPath.includes('\0')) return null;
    const segments = decodedPath.split('/');
    if (segments.some((s) => s === '..')) return null;
  }
  const normalized = rawPathname ? path.posix.normalize(rawPathname).replace(/\/+$/, '') : '';
  const pathname = normalized === '/' ? '' : normalized;
  const query = match[3] || '';
  return { peer, pathname, query, raw };
}

function stripLocalPrefix(rawAddress) {
  const raw = String(rawAddress || '').trim();
  if (/^local:\/\//i.test(raw)) return raw.slice('local://'.length);
  if (/^file:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return process.platform === 'win32'
        ? decodeURIComponent(u.pathname).replace(/^\/([a-zA-Z]:)/, '$1')
        : decodeURIComponent(u.pathname);
    } catch {
      return raw.slice('file://'.length);
    }
  }
  return raw;
}

function normalizeRemotePollResponse(data, remoteJobId, format = 'auto') {
  const entry = data && remoteJobId && data[remoteJobId] ? data[remoteJobId] : data;

  // ComfyUI history shape: { status: { completed: true | status_str: 'error' }, outputs: { nodeId: { videos/images: [...] } } }
  if (format === 'comfyui' || entry?.status?.completed === true || entry?.status?.status_str || (entry?.outputs && !Array.isArray(entry.outputs))) {
    if (entry?.status?.completed === true || (entry?.outputs && !Array.isArray(entry.outputs))) {
      const outputs = [];
      for (const nodeOut of Object.values(entry.outputs || {})) {
        if (!nodeOut || typeof nodeOut !== 'object') continue;
        for (const list of Object.values(nodeOut)) {
          if (Array.isArray(list)) {
            for (const item of list) {
              if (item?.filename || item?.url || item?.path) outputs.push(item);
            }
          }
        }
      }
      return {
        ok: true,
        status: 'done',
        progress: 100,
        outputs,
        raw: entry,
      };
    }
    if (entry?.status?.status_str === 'error') {
      return {
        ok: false,
        status: 'failed',
        progress: 0,
        reason:
          entry.status?.messages?.[0]?.[1]?.exception_message ||
          entry.error ||
          'Workflow execution error',
        raw: entry,
      };
    }
    return {
      ok: true,
      status: 'running',
      progress: typeof entry?.progress === 'number' ? entry.progress : 0,
      eta: entry?.eta,
      raw: entry,
    };
  }

  // Generic job queue response shape
  const rawStatus = String(entry?.status || '').toLowerCase();
  const mappedStatus =
    rawStatus === 'completed' || rawStatus === 'done'
      ? 'done'
      : rawStatus === 'failed' || rawStatus === 'error'
        ? 'failed'
        : rawStatus === 'waiting_for_node'
          ? 'waiting_for_node'
          : rawStatus === 'running'
            ? 'running'
            : 'queued';

  const outputs = Array.isArray(entry?.outputs)
    ? entry.outputs
    : entry?.outputUrl
      ? [{ url: entry.outputUrl }]
      : entry?.outputPath
        ? [{ path: entry.outputPath }]
        : [];

  return {
    ok: mappedStatus !== 'failed',
    status: mappedStatus,
    progress:
      typeof entry?.progress === 'number'
        ? entry.progress
        : mappedStatus === 'done'
          ? 100
          : 0,
    eta: entry?.eta,
    thumbUrl: entry?.thumbUrl || entry?.thumbnail,
    thumbPath: entry?.thumbPath || entry?.liveThumbnail,
    outputs,
    reason: entry?.error || entry?.reason,
    raw: entry,
  };
}

async function executeHttpSubmit({
  baseUrl,
  nodeLabel,
  sourceTransport,
  fetchImpl,
  headers,
  timeoutMs,
  job,
}) {
  if (!baseUrl) {
    return {
      ok: false,
      status: 'waiting_for_node',
      reason: `No endpoint configured for '${nodeLabel}'.`,
      sourceTransport,
    };
  }
  const submitPath = job?.submitPath || '/jobs';
  let url;
  try {
    url = joinEndpoint(baseUrl, submitPath);
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      reason: redactSecrets(err?.message || 'Invalid outbound endpoint'),
      sourceTransport,
    };
  }
  const bodyObj = job?.body ?? job?.payload ?? job ?? {};

  try {
    const res = await fetchImpl(url, {
      method: job?.method || 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...(headers || {}),
        ...(job?.headers || {}),
      },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        return {
          ok: false,
          status: 'waiting_for_node',
          reason: `Render node '${nodeLabel}' temporarily unavailable (HTTP ${res.status}).`,
          sourceTransport,
        };
      }
      const errText = redactSecrets(await res.text().catch(() => ''));
      return {
        ok: false,
        status: 'failed',
        reason: `Submit rejected by '${nodeLabel}' (HTTP ${res.status}): ${errText.slice(0, 160)}`,
        sourceTransport,
      };
    }

    const data = await res.json();
    const remoteJobId = data.prompt_id || data.jobId || data.id || null;
    const status = data.status === 'running' ? 'running' : 'queued';
    return {
      ok: true,
      status,
      remoteJobId,
      queuePosition: data.queuePosition,
      queueNumber: data.number,
      eta: data.eta,
      raw: data,
      sourceTransport,
    };
  } catch (err) {
    if (isUnreachableError(err)) {
      return {
        ok: false,
        status: 'waiting_for_node',
        reason: `Render node '${nodeLabel}' is currently unreachable.`,
        sourceTransport,
      };
    }
    return {
      ok: false,
      status: 'failed',
      reason: redactSecrets(err?.message || 'Unknown transport submit error'),
      sourceTransport,
    };
  }
}

async function executeHttpPoll({
  baseUrl,
  nodeLabel,
  sourceTransport,
  fetchImpl,
  headers,
  timeoutMs,
  jobId,
  context = {},
}) {
  if (!baseUrl || !jobId) {
    return {
      ok: false,
      status: 'waiting_for_node',
      progress: 0,
      sourceTransport,
    };
  }
  const statusTemplate = context.statusPath || '/jobs/{id}';
  const statusPath = statusTemplate.replace('{id}', encodeURIComponent(jobId));
  let url;
  try {
    url = joinEndpoint(baseUrl, statusPath);
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      progress: 0,
      reason: redactSecrets(err?.message || 'Invalid poll endpoint'),
      sourceTransport,
    };
  }

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        ...(headers || {}),
        ...(context.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      if (res.status >= 500) {
        return {
          ok: false,
          status: 'waiting_for_node',
          progress: 0,
          reason: `Render node '${nodeLabel}' returned HTTP ${res.status}.`,
          sourceTransport,
        };
      }
      if (context.responseFormat === 'comfyui') {
        return {
          ok: false,
          status: 'running',
          progress: 0,
          sourceTransport,
        };
      }
      return {
        ok: false,
        status: 'failed',
        progress: 0,
        reason: `Job '${jobId}' poll returned HTTP ${res.status}.`,
        sourceTransport,
      };
    }

    const data = await res.json();
    const normalized = normalizeRemotePollResponse(data, jobId, context.responseFormat || 'auto');
    return {
      ...normalized,
      sourceTransport,
    };
  } catch (err) {
    if (isUnreachableError(err)) {
      return {
        ok: false,
        status: 'waiting_for_node',
        progress: 0,
        reason: `Render node '${nodeLabel}' is currently unreachable.`,
        sourceTransport,
      };
    }
    return {
      ok: false,
      status: 'failed',
      progress: 0,
      reason: redactSecrets(err?.message || 'Poll failed'),
      sourceTransport,
    };
  }
}

async function executeHttpCancel({
  baseUrl,
  nodeLabel,
  sourceTransport,
  fetchImpl,
  headers,
  timeoutMs,
  jobId,
  context = {},
}) {
  if (!baseUrl || !jobId) {
    return { ok: false, status: 'waiting_for_node', sourceTransport };
  }
  const cancelTemplate = context.cancelPath || '/jobs/{id}/cancel';
  const cancelPath = cancelTemplate.replace('{id}', encodeURIComponent(jobId));
  let url;
  try {
    url = joinEndpoint(baseUrl, cancelPath);
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      reason: redactSecrets(err?.message || 'Invalid cancel endpoint'),
      sourceTransport,
    };
  }

  try {
    const init = {
      method: context.method || 'POST',
      redirect: 'manual',
      headers: {
        ...(context.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(headers || {}),
        ...(context.headers || {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (context.body !== undefined) {
      init.body = JSON.stringify(context.body);
    }
    const res = await fetchImpl(url, init);
    return {
      ok: res.ok,
      status: res.ok ? 'cancelled' : 'failed',
      sourceTransport,
    };
  } catch (err) {
    if (isUnreachableError(err)) {
      return {
        ok: false,
        status: 'waiting_for_node',
        reason: `Render node '${nodeLabel}' is currently unreachable.`,
        sourceTransport,
      };
    }
    return {
      ok: false,
      status: 'failed',
      reason: redactSecrets(err?.message || 'Cancel failed'),
      sourceTransport,
    };
  }
}

// ============================================================================
// Base GenerationTransport Interface
// ============================================================================

export class GenerationTransport {
  constructor(kind) {
    this.kind = SourceTransportKindSchema.parse(kind);
  }

  getSourceTransport() {
    throw new Error(`${this.constructor.name}.getSourceTransport() must be implemented`);
  }

  describeSource() {
    return formatSourceTransportLine(this.getSourceTransport());
  }

  async submit(_job) {
    throw new Error(`${this.constructor.name}.submit() must be implemented`);
  }

  async poll(_jobId, _context) {
    throw new Error(`${this.constructor.name}.poll() must be implemented`);
  }

  async cancel(_jobId, _context) {
    throw new Error(`${this.constructor.name}.cancel() must be implemented`);
  }

  async pushHandleEvent(_event) {
    return {
      ok: false,
      supported: false,
      status: 'unsupported',
      reason: `Transport '${this.kind}' does not accept open-handle push events.`,
      sourceTransport: this.getSourceTransport(),
    };
  }
}

// ============================================================================
// 1. LocalProcessTransport (kind: 'local')
// ============================================================================

export const LocalProcessTransport = createLocalProcessTransport(GenerationTransport, {
  stripLocalPrefix, assertValidJobId, normalizeRemotePollResponse,
});

// ============================================================================
// 2. HttpApiTransport (kind: 'http')
// ============================================================================

export class HttpApiTransport extends GenerationTransport {
  constructor(config = {}, options = {}) {
    super('http');
    this.baseUrl = normalizeBaseUrl(config.address || config.baseUrl || options.baseUrl || '');
    this.nodeName = config.name || config.nodeName || undefined;
    this.label = config.label || this.nodeName || this.baseUrl || 'http-node';
    this.fetchImpl = options.fetchImpl || config.fetchImpl || globalThis.fetch;
    this.headers = options.headers || config.headers || {};
    this.timeoutMs = options.timeoutMs || config.timeoutMs || 10_000;
  }

  getSourceTransport() {
    return SourceTransportSchema.parse({
      kind: 'http',
      label: this.label,
      ...(this.nodeName ? { nodeName: this.nodeName } : {}),
    });
  }

  async submit(job = {}) {
    return executeHttpSubmit({
      baseUrl: this.baseUrl,
      nodeLabel: this.nodeName || this.label,
      sourceTransport: this.getSourceTransport(),
      fetchImpl: this.fetchImpl,
      headers: this.headers,
      timeoutMs: this.timeoutMs,
      job,
    });
  }

  async poll(jobId, context = {}) {
    return executeHttpPoll({
      baseUrl: this.baseUrl,
      nodeLabel: this.nodeName || this.label,
      sourceTransport: this.getSourceTransport(),
      fetchImpl: this.fetchImpl,
      headers: this.headers,
      timeoutMs: Math.min(this.timeoutMs, 8_000),
      jobId,
      context,
    });
  }

  async cancel(jobId, context = {}) {
    return executeHttpCancel({
      baseUrl: this.baseUrl,
      nodeLabel: this.nodeName || this.label,
      sourceTransport: this.getSourceTransport(),
      fetchImpl: this.fetchImpl,
      headers: this.headers,
      timeoutMs: Math.min(this.timeoutMs, 5_000),
      jobId,
      context,
    });
  }
}

// ============================================================================
// 3. MeshPeerTransport (kind: 'mesh')
// ============================================================================

export class MeshPeerTransport extends GenerationTransport {
  constructor(config = {}, options = {}) {
    super('mesh');
    this.rawAddress = String(config.address || config.url || '').trim();
    const parsed = parseMeshUrl(this.rawAddress);
    if (/^mesh:\/\//i.test(this.rawAddress) && !parsed) {
      throw new HttpError(400, `Invalid mesh URL '${redactSecrets(this.rawAddress)}'`, 'invalid_mesh_url');
    }
    this.peer = config.peer || options.peer || parsed?.peer || 'mesh-peer';
    if (!VALID_MESH_PEER_RE.test(this.peer) || this.peer === '.' || this.peer === '..' || this.peer.includes('..')) {
      throw new HttpError(400, `Invalid mesh peer '${this.peer}'`, 'invalid_mesh_url');
    }
    this.meshPrefixPath = parsed?.pathname || '';
    this.nodeName = config.name || config.nodeName || undefined;
    this.label = config.label || this.peer || this.nodeName || 'mesh-peer';
    this.resolveMeshUrl = options.resolveMeshUrl || config.resolveMeshUrl || null;
    this.peerMap = options.peerMap || config.peerMap || null;
    this.meshBaseUrl = options.meshBaseUrl || config.meshBaseUrl || null;
    this.fetchImpl = options.fetchImpl || config.fetchImpl || globalThis.fetch;
    this.headers = options.headers || config.headers || {};
    this.timeoutMs = options.timeoutMs || config.timeoutMs || 10_000;
  }

  getSourceTransport() {
    return SourceTransportSchema.parse({
      kind: 'mesh',
      label: this.label,
      peer: this.peer,
      ...(this.nodeName ? { nodeName: this.nodeName } : {}),
    });
  }

  async resolveEndpointBase() {
    if (typeof this.resolveMeshUrl === 'function') {
      const resolved = await this.resolveMeshUrl(this.rawAddress || `mesh://${this.peer}`, {
        peer: this.peer,
        pathname: this.meshPrefixPath,
      });
      return normalizeBaseUrl(resolved);
    }
    if (this.peerMap && typeof this.peerMap === 'object' && this.peerMap[this.peer]) {
      return joinEndpoint(this.peerMap[this.peer], this.meshPrefixPath);
    }
    if (this.meshBaseUrl) {
      const suffix = this.meshPrefixPath
        ? `/mesh/${encodeURIComponent(this.peer)}${this.meshPrefixPath}`
        : `/mesh/${encodeURIComponent(this.peer)}`;
      return joinEndpoint(this.meshBaseUrl, suffix);
    }
    if (/^https?:\/\//i.test(this.rawAddress)) {
      return assertSafeOutboundUrl(normalizeBaseUrl(this.rawAddress)).replace(/\/+$/, '');
    }
    return '';
  }

  async submit(job = {}) {
    const sourceTransport = this.getSourceTransport();
    const baseUrl = await this.resolveEndpointBase();
    if (!baseUrl) {
      return {
        ok: false,
        status: 'waiting_for_node',
        reason: `Mesh peer '${this.peer}' could not be resolved to a reachable endpoint.`,
        sourceTransport,
      };
    }
    return executeHttpSubmit({
      baseUrl,
      nodeLabel: this.peer,
      sourceTransport,
      fetchImpl: this.fetchImpl,
      headers: {
        'X-Domios-Mesh-Peer': this.peer,
        ...this.headers,
      },
      timeoutMs: this.timeoutMs,
      job,
    });
  }

  async poll(jobId, context = {}) {
    const sourceTransport = this.getSourceTransport();
    const baseUrl = await this.resolveEndpointBase();
    if (!baseUrl) {
      return {
        ok: false,
        status: 'waiting_for_node',
        progress: 0,
        reason: `Mesh peer '${this.peer}' could not be resolved to a reachable endpoint.`,
        sourceTransport,
      };
    }
    return executeHttpPoll({
      baseUrl,
      nodeLabel: this.peer,
      sourceTransport,
      fetchImpl: this.fetchImpl,
      headers: {
        'X-Domios-Mesh-Peer': this.peer,
        ...this.headers,
      },
      timeoutMs: Math.min(this.timeoutMs, 8_000),
      jobId,
      context,
    });
  }

  async cancel(jobId, context = {}) {
    const sourceTransport = this.getSourceTransport();
    const baseUrl = await this.resolveEndpointBase();
    if (!baseUrl) {
      return {
        ok: false,
        status: 'waiting_for_node',
        reason: `Mesh peer '${this.peer}' could not be resolved to a reachable endpoint.`,
        sourceTransport,
      };
    }
    return executeHttpCancel({
      baseUrl,
      nodeLabel: this.peer,
      sourceTransport,
      fetchImpl: this.fetchImpl,
      headers: {
        'X-Domios-Mesh-Peer': this.peer,
        ...this.headers,
      },
      timeoutMs: Math.min(this.timeoutMs, 5_000),
      jobId,
      context,
    });
  }
}

// ============================================================================
// 4. OpenHandleTransport (kind: 'handle') — Zero Studio Polling
// ============================================================================

export function normalizeGenerationHandleEvent(rawEvent = {}, defaults = {}) {
  const payload = rawEvent.payload && typeof rawEvent.payload === 'object' ? rawEvent.payload : rawEvent;
  const meta = rawEvent.meta || payload.meta || {};
  const rawKind = String(payload.type || payload.event || payload.action || 'update').trim();

  let canonicalAction;
  switch (rawKind) {
    case 'add':
    case 'queued':
    case 'start':
      canonicalAction = 'add';
      break;
    case 'complete':
    case 'completed':
    case 'done':
      canonicalAction = 'complete';
      break;
    case 'fail':
    case 'failed':
    case 'error':
      canonicalAction = 'fail';
      break;
    case 'liveThumbnail':
    case 'live_thumbnail':
    case 'thumbnail':
    case 'progress':
    case 'update':
    default:
      canonicalAction = 'update';
      break;
  }

  const agentTab =
    payload.sourceTransport?.agentTab ||
    payload.agentTab ||
    meta.senderTabTitle ||
    meta.senderTabId ||
    defaults.agentTab ||
    undefined;

  const label =
    payload.sourceTransport?.label ||
    payload.label ||
    agentTab ||
    defaults.label ||
    'open-handle';

  const sourceTransport = SourceTransportSchema.parse({
    kind: 'handle',
    label,
    ...(agentTab ? { agentTab } : {}),
    ...(payload.nodeName || payload.sourceTransport?.nodeName
      ? { nodeName: payload.nodeName || payload.sourceTransport?.nodeName }
      : {}),
  });

  const actor = {
    kind: 'agent',
    ...(meta.senderTabId ? { tab: meta.senderTabId } : {}),
    ...(meta.senderTabTitle || agentTab ? { name: meta.senderTabTitle || agentTab } : {}),
  };

  const thumbPath = payload.thumbPath || payload.liveThumbnail;

  let op;
  if (canonicalAction === 'add') {
    op = {
      op: 'add_generation',
      id: payload.generationId,
      clipId: payload.clipId,
      trackId: payload.trackId,
      name: payload.name,
      startSec: payload.startSec,
      durationSec: payload.durationSec ?? 5,
      engineId: payload.engineId,
      generator: payload.generator,
      model: payload.model,
      workflow: payload.workflow,
      status: payload.status,
      nodeId: payload.nodeId,
      nodeName: payload.nodeName,
      gpuLabel: payload.gpuLabel,
      machine: payload.machine,
      gpu: payload.gpu,
      sourceTransport,
      queuePosition: payload.queuePosition,
      eta: payload.eta,
      thumbPath,
    };
  } else if (canonicalAction === 'complete') {
    op = {
      op: 'complete_generation',
      clipId: payload.clipId,
      generationId: payload.generationId,
      takeId: payload.takeId,
      mediaId: payload.mediaId,
      mediaPath: payload.mediaPath,
      thumbPath,
      durationSec: payload.durationSec,
      originalRefHash: payload.originalRefHash,
      engineId: payload.engineId,
      recipe: payload.recipe,
      nodeName: payload.nodeName,
      sourceTransport,
      gateVerdict: payload.gateVerdict,
      version: payload.version,
    };
  } else if (canonicalAction === 'fail') {
    op = {
      op: 'fail_generation',
      clipId: payload.clipId,
      generationId: payload.generationId,
      reason: payload.reason || payload.error || 'generation failed',
    };
  } else {
    op = {
      op: 'update_generation',
      clipId: payload.clipId,
      generationId: payload.generationId,
      status: payload.status,
      progress: payload.progress,
      eta: payload.eta,
      engineId: payload.engineId,
      nodeId: payload.nodeId,
      nodeName: payload.nodeName,
      gpuLabel: payload.gpuLabel,
      machine: payload.machine,
      gpu: payload.gpu,
      sourceTransport,
      queuePosition: payload.queuePosition,
      thumbPath,
    };
  }

  // Strip undefined properties cleanly so Zod strict checks stay tidy
  for (const k of Object.keys(op)) {
    if (op[k] === undefined) delete op[k];
  }

  return {
    eventType: rawKind,
    canonicalAction,
    slug: rawEvent.slug || payload.projectSlug,
    actor,
    sourceTransport,
    op,
    payload,
  };
}

export class OpenHandleTransport extends GenerationTransport {
  constructor(config = {}, options = {}) {
    super('handle');
    this.agentTab = config.agentTab || options.agentTab || config.name || undefined;
    this.label = config.label || this.agentTab || 'open-handle';
    this.onHandleEvent = options.onHandleEvent || config.onHandleEvent || null;
    this.onCancel = options.onCancel || config.onCancel || null;
    this.supportsPolling = false;
    this.pollRequests = 0;
    this.jobs = new Map();
  }

  getSourceTransport() {
    return SourceTransportSchema.parse({
      kind: 'handle',
      label: this.label,
      ...(this.agentTab ? { agentTab: this.agentTab } : {}),
    });
  }

  async submit(job = {}) {
    const sourceTransport = this.getSourceTransport();
    const remoteJobId =
      job.generationId ||
      job.jobId ||
      job.id ||
      `handle_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const state = {
      jobId: remoteJobId,
      clipId: job.clipId,
      status: job.status || 'queued',
      progress: 0,
      eta: job.eta,
      thumbPath: job.thumbPath || job.liveThumbnail,
      outputs: [],
      sourceTransport,
      updatedAt: new Date().toISOString(),
    };
    this.jobs.set(remoteJobId, state);
    return {
      ok: true,
      status: state.status,
      remoteJobId,
      pollingRequired: false,
      sourceTransport,
    };
  }

  async poll(jobId) {
    // Open-handle transport is strictly push-based: NEVER performs outbound polling!
    const sourceTransport = this.getSourceTransport();
    const state = this.jobs.get(jobId);
    if (!state) {
      return {
        ok: false,
        status: 'waiting_for_node',
        progress: 0,
        pollingRequired: false,
        sourceTransport,
      };
    }
    return {
      ok: state.status !== 'failed',
      status: state.status,
      progress: state.progress,
      eta: state.eta,
      thumbPath: state.thumbPath,
      outputs: state.outputs || [],
      ...(state.reason ? { reason: state.reason } : {}),
      pollingRequired: false,
      sourceTransport: state.sourceTransport || sourceTransport,
    };
  }

  async cancel(jobId) {
    const sourceTransport = this.getSourceTransport();
    const state = this.jobs.get(jobId);
    if (state) {
      state.status = 'cancelled';
      state.updatedAt = new Date().toISOString();
    }
    if (typeof this.onCancel === 'function') {
      await this.onCancel(jobId);
    }
    return {
      ok: true,
      status: 'cancelled',
      pollingRequired: false,
      sourceTransport,
    };
  }

  async pushHandleEvent(event) {
    const normalized = normalizeGenerationHandleEvent(event, {
      agentTab: this.agentTab,
      label: this.label,
    });
    const key = normalized.payload.generationId || normalized.payload.clipId || 'default';
    const prev = this.jobs.get(key) || {
      jobId: key,
      clipId: normalized.payload.clipId,
      status: 'queued',
      progress: 0,
      outputs: [],
      sourceTransport: normalized.sourceTransport,
    };

    const next = {
      ...prev,
      clipId: normalized.payload.clipId ?? prev.clipId,
      sourceTransport: normalized.sourceTransport,
      updatedAt: new Date().toISOString(),
    };

    if (normalized.canonicalAction === 'add') {
      next.status = normalized.payload.status || 'queued';
      next.progress = normalized.payload.progress ?? 0;
    } else if (normalized.canonicalAction === 'complete') {
      next.status = 'done';
      next.progress = 100;
      next.eta = 0;
      if (normalized.payload.mediaId || normalized.payload.mediaPath) {
        next.outputs = [
          {
            ...(normalized.payload.mediaId ? { mediaId: normalized.payload.mediaId } : {}),
            ...(normalized.payload.mediaPath ? { path: normalized.payload.mediaPath } : {}),
          },
        ];
      }
    } else if (normalized.canonicalAction === 'fail') {
      next.status = 'failed';
      next.reason = normalized.payload.reason || normalized.payload.error || 'generation failed';
    } else {
      if (normalized.payload.status) next.status = normalized.payload.status;
      else if (typeof normalized.payload.progress === 'number' && normalized.payload.progress > 0) {
        next.status = 'running';
      }
      if (typeof normalized.payload.progress === 'number') next.progress = normalized.payload.progress;
      if (normalized.payload.eta !== undefined) next.eta = normalized.payload.eta;
    }

    if (normalized.payload.thumbPath || normalized.payload.liveThumbnail) {
      next.thumbPath = normalized.payload.thumbPath || normalized.payload.liveThumbnail;
    }

    this.jobs.set(key, next);

    let handlerResult = null;
    if (typeof this.onHandleEvent === 'function') {
      handlerResult = await this.onHandleEvent(normalized);
    }

    return {
      ok: true,
      eventType: normalized.eventType,
      action: normalized.canonicalAction,
      op: normalized.op,
      actor: normalized.actor,
      state: next,
      result: handlerResult,
      sourceTransport: normalized.sourceTransport,
      pollingRequired: false,
    };
  }
}

// ============================================================================
// Factory: createGenerationTransport(nodeOrConfig, options)
// ============================================================================

export function inferTransportKind(nodeOrConfig = {}, options = {}) {
  const explicit = options.transportKind || options.kind || nodeOrConfig?.transportKind || nodeOrConfig?.kind;
  if (explicit && SourceTransportKindSchema.safeParse(explicit).success) {
    return explicit;
  }
  const address = String(nodeOrConfig?.address || nodeOrConfig?.url || '').trim();
  if (/^mesh:\/\//i.test(address) || nodeOrConfig?.peer || options.peer) {
    return 'mesh';
  }
  if (/^handle:\/\//i.test(address) || nodeOrConfig?.agentTab || options.agentTab) {
    return 'handle';
  }
  if (
    /^local:\/\//i.test(address) ||
    /^file:\/\//i.test(address) ||
    nodeOrConfig?.dropDir ||
    options.dropDir ||
    nodeOrConfig?.command ||
    options.command
  ) {
    return 'local';
  }
  return 'http';
}

export function createGenerationTransport(nodeOrConfig = {}, options = {}) {
  if (nodeOrConfig instanceof GenerationTransport) {
    return nodeOrConfig;
  }
  const kind = inferTransportKind(nodeOrConfig, options);
  switch (kind) {
    case 'local':
      return new LocalProcessTransport(nodeOrConfig, options);
    case 'http':
      return new HttpApiTransport(nodeOrConfig, options);
    case 'mesh':
      return new MeshPeerTransport(nodeOrConfig, options);
    case 'handle':
      return new OpenHandleTransport(nodeOrConfig, options);
    default:
      return new HttpApiTransport(nodeOrConfig, options);
  }
}
