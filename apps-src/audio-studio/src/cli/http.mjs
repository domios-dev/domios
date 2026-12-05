import { CliExitError } from './errors.mjs';
import { fetchWithRetry, resolveRetryBudgetMs } from './retry.mjs';

function cleanApiPath(p) {
  return String(p || '').replace(/^\/+/, '');
}

function formatUnreachableCause(err) {
  if (!err || typeof err !== 'object') return '';
  const code = err.cause?.code || err.code;
  if (typeof code === 'string' && code.trim()) return code.trim();
  const causeMsg = err.cause?.message;
  if (typeof causeMsg === 'string' && causeMsg.trim()) return causeMsg.trim();
  if (typeof err.name === 'string' && err.name && err.name !== 'Error' && err.name !== 'TypeError') {
    return err.name;
  }
  if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  return '';
}

export function buildActorFromEnv(env = process.env) {
  const actor = { kind: 'agent' };
  if (env.CODETERM_TAB_ID) actor.tab = env.CODETERM_TAB_ID;
  if (env.CODETERM_TASK_ID) actor.task = env.CODETERM_TASK_ID;
  if (env.AUS_ACTOR_LABEL) actor.label = env.AUS_ACTOR_LABEL;
  return actor;
}

export function mapHttpError(status, body) {
  const b = body && typeof body === 'object' ? body : {};
  let err;
  if (status === 409 && b.error === 'revision_conflict') {
    err = new CliExitError(`project changed (rev ${b.currentRevision}), re-read with aus status`, 1);
  } else if (status === 503 && b.error === 'service_unavailable') {
    err = new CliExitError('audio engine not available in this build', 1);
  } else if (status === 503 && b.error === 'browser_unavailable') {
    err = new CliExitError(b.message || 'No browser is available for snapshots.', 1);
  } else if (status === 403 && b.error === 'owner_read_only') {
    err = new CliExitError(`Operation "${b.op || 'unknown'}" is not allowed for the owner surface.`, 1);
  } else if (status === 400 && b.error === 'op_invalid' && Array.isArray(b.refusals) && b.refusals.length > 0) {
    const first = b.refusals[0];
    const where = first.id ? ` (${first.id})` : '';
    const more = b.refusals.length > 1 ? ` (+${b.refusals.length - 1} more)` : '';
    err = new CliExitError(`${first.rule}${where}: ${first.message}${more}`, 1);
  } else if (typeof b.message === 'string' && b.message.trim()) {
    err = new CliExitError(b.message, 1);
  } else if (typeof b.error === 'string' && b.error.trim()) {
    err = new CliExitError(`${b.error} (HTTP ${status}).`, 1);
  } else {
    err = new CliExitError(`Request failed with HTTP ${status}.`, 1);
  }
  err.status = status;
  err.body = b;
  return err;
}

async function parseErrorBody(res) {
  const ct = res.headers.get('content-type') || '';
  try {
    if (ct.includes('application/json')) {
      return await res.json();
    }
    const text = await res.text();
    return text ? { message: text } : {};
  } catch {
    return {};
  }
}

/**
 * Creates a CliApi object per CONTRACT §13.3.
 * @param {{
 *   baseUrl: string;
 *   project?: string;
 *   flags?: Record<string, unknown>;
 *   env?: NodeJS.ProcessEnv;
 *   cwd?: string;
 *   stdout?: { write(chunk: string): unknown };
 *   stderr?: { write(chunk: string): unknown };
 *   discovery?: unknown;
 *   retryBudgetMs?: number;
 *   retryState?: { notified: boolean };
 *   retryInitialDelayMs?: number;
 *   retryMaxDelayMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} opts
 */
export function createCliApi({
  baseUrl,
  project,
  flags = {},
  env = process.env,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  discovery = null,
  retryBudgetMs,
  retryState,
  retryInitialDelayMs,
  retryMaxDelayMs,
  fetchImpl,
}) {
  const json = Boolean(flags.json);
  const actor = buildActorFromEnv(env);
  if (typeof flags.as === 'string' && flags.as.trim()) actor.label = flags.as.trim();
  const budgetMs = resolveRetryBudgetMs({ retryBudgetMs }, env);
  const sharedRetryState = retryState ?? { notified: false };

  function apiUrl(relPath) {
    return `${baseUrl}/api/${cleanApiPath(relPath)}`;
  }

  async function doFetch(relPath, init = {}) {
    let res;
    try {
      res = await fetchWithRetry(apiUrl(relPath), init, {
        budgetMs,
        stderr,
        retryState: sharedRetryState,
        initialDelayMs: retryInitialDelayMs,
        maxDelayMs: retryMaxDelayMs,
        fetch: fetchImpl,
      });
    } catch (err) {
      const detail = formatUnreachableCause(err);
      const suffix = detail ? ` (${detail})` : '';
      throw new CliExitError(`Audio Studio backend is unreachable at ${baseUrl}${suffix}.`, 3);
    }
    if (!res.ok) {
      const body = await parseErrorBody(res);
      throw mapHttpError(res.status, body);
    }
    return res;
  }

  async function warnIfSilentExport(relPath, payload) {
    if (!/(?:^|\/)(?:render|export)$/.test(cleanApiPath(relPath))) return;
    const loudness = Number(payload?.loudnessLufs);
    if (!(loudness < -70)) return;
    const slug = api.project;
    if (!slug) return;
    const reasons = [];
    try {
      const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
      const patterns = new Map((doc.patterns ?? []).map((pattern) => [pattern.id, pattern]));
      const emptyClips = (doc.clips ?? []).filter((clip) =>
        clip.source?.kind === 'pattern' && (patterns.get(clip.source.patternId)?.notes?.length ?? 0) === 0,
      );
      if (emptyClips.length) {
        reasons.push(`empty patterns in clips ${emptyClips.map((clip) => `${clip.id} ${clip.source.patternId}`).join(', ')}`);
      }
      if ((doc.lanes ?? []).length && doc.lanes.every((lane) => lane.mute)) reasons.push('all lanes muted');
      const zeroed = Number(payload.zeroedSamples ?? payload.nanGuard?.zeroedSamples ?? 0);
      if (zeroed > 0) reasons.push(`NaN guard zeroed ${zeroed} samples`);
      const hasContent = (doc.clips ?? []).length > 0 || (doc.patterns ?? []).some((pattern) => (pattern.notes ?? []).length > 0);
      if (hasContent && reasons.length === 0) reasons.push('possible NaN guard (zeroed sample count unavailable)');
      if (!hasContent) return;
    } catch {
      reasons.push('project content could not be inspected');
    }
    stderr.write(`warning: ${cleanApiPath(relPath).endsWith('/render') ? 'render' : 'export'} below -70 LUFS; reason=${reasons.join('; ')}\n`);
  }

  const api = {
    baseUrl,
    discovery,
    cwd,
    env,
    actor,
    project,
    json,

    requireProject() {
      if (!api.project) {
        throw new CliExitError(
          'No project selected; pass --project <slug>, set AUS_PROJECT, or run "aus project use <slug>".',
          2,
        );
      }
      return api.project;
    },

    async get(relPath) {
      const res = await doFetch(relPath, { headers: { accept: 'application/json' } });
      return res.json();
    },

    async getText(relPath) {
      const res = await doFetch(relPath);
      return res.text();
    },

    async getBytes(relPath) {
      const res = await doFetch(relPath);
      return new Uint8Array(await res.arrayBuffer());
    },

    async post(relPath, body) {
      const init = {
        method: 'POST',
        headers: { accept: 'application/json' },
      };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await doFetch(relPath, init);
      const payload = await res.json();
      await warnIfSilentExport(relPath, payload);
      return payload;
    },

    async postBytes(relPath, body) {
      const init = {
        method: 'POST',
        headers: { accept: 'application/octet-stream, image/png, audio/wav, */*' },
      };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await doFetch(relPath, init);
      return new Uint8Array(await res.arrayBuffer());
    },

    async del(relPath) {
      const res = await doFetch(relPath, {
        method: 'DELETE',
        headers: { accept: 'application/json' },
      });
      return res.json();
    },

    async ops(opsList, opts = {}) {
      const slug = api.requireProject();
      const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : Boolean(flags['dry-run']);
      const rawNote =
        typeof opts.note === 'string'
          ? opts.note
          : typeof flags.note === 'string'
            ? flags.note
            : undefined;
      const note = rawNote && rawNote.trim() ? rawNote.trim() : undefined;

      let expectedRevision;
      if (opts.revisionAfterImport !== undefined) {
        expectedRevision = opts.revisionAfterImport;
      } else if (flags['expect-rev'] !== undefined && flags['expect-rev'] !== true) {
        const parsedRev = Number(flags['expect-rev']);
        if (!Number.isInteger(parsedRev) || parsedRev < 0) {
          api.fail('Flag --expect-rev must be a non-negative integer.', 2);
        }
        expectedRevision = parsedRev;
      } else if (opts.expectedRevision !== undefined) {
        expectedRevision = opts.expectedRevision;
      } else {
        const doc = await api.get(`projects/${encodeURIComponent(slug)}`);
        expectedRevision = doc.revision;
      }

      return api.post(`projects/${encodeURIComponent(slug)}/ops`, {
        expectedRevision,
        actor,
        ops: opsList,
        dryRun,
        ...(note ? { note } : {}),
      });
    },

    events(onEvent) {
      const controller = new AbortController();
      const qs = api.project ? `?project=${encodeURIComponent(api.project)}` : '';
      const done = (async () => {
        let res;
        try {
          res = await fetch(apiUrl(`events${qs}`), {
            headers: { accept: 'text/event-stream' },
            signal: controller.signal,
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          const detail = formatUnreachableCause(err);
          const suffix = detail ? ` (${detail})` : '';
          throw new CliExitError(`Audio Studio backend is unreachable at ${baseUrl}${suffix}.`, 3);
        }
        if (!res.ok) {
          const body = await parseErrorBody(res);
          throw mapHttpError(res.status, body);
        }
        const reader = res.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { value, done: streamDone } = await reader.read();
            if (streamDone) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() ?? '';
            for (const frame of frames) {
              const dataLines = frame
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart());
              if (dataLines.length === 0) continue;
              try {
                const payload = JSON.parse(dataLines.join('\n'));
                onEvent(payload);
              } catch {
                // Ignore malformed non-JSON event frames.
              }
            }
          }
        } catch {
          if (!controller.signal.aborted) throw new CliExitError('Event stream disconnected.', 3);
        } finally {
          reader.releaseLock();
        }
      })();

      return {
        stop() {
          controller.abort();
        },
        done,
      };
    },

    print(value, human) {
      if (json) {
        stdout.write(`${JSON.stringify(value, null, 2)}\n`);
        return;
      }
      if (typeof human === 'function') {
        stdout.write(`${human()}\n`);
      } else if (typeof human === 'string') {
        stdout.write(`${human}\n`);
      } else if (typeof value === 'string') {
        stdout.write(`${value}\n`);
      } else {
        stdout.write(`${JSON.stringify(value, null, 2)}\n`);
      }
    },

    fail(message, exitCode = 1) {
      throw new CliExitError(message, exitCode);
    },

    stderr,
  };

  return api;
}
