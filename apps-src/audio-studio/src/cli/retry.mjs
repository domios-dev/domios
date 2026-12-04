export const DEFAULT_RETRY_BUDGET_MS = 10_000;

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
]);

export function isConnectionError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.retryableConnection === true) return true;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const code = err.code ?? err.cause?.code;
  if (typeof code === 'string' && CONNECTION_ERROR_CODES.has(code)) return true;
  // Undici / Node fetch throws TypeError("fetch failed") on transport failures
  if (err instanceof TypeError && /fetch failed|network|socket|connect/i.test(err.message || '')) {
    return true;
  }
  return false;
}

export function resolveRetryBudgetMs(opts = {}, env = process.env) {
  if (typeof opts.retryBudgetMs === 'number' && Number.isFinite(opts.retryBudgetMs) && opts.retryBudgetMs >= 0) {
    return opts.retryBudgetMs;
  }
  const raw = env?.AUS_RETRY_BUDGET_MS;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_RETRY_BUDGET_MS;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Retries transient connection errors with exponential backoff up to the configured retry budget (default 10 s). */
export async function retryConnection(fn, opts = {}) {
  const budgetMs = opts.budgetMs ?? DEFAULT_RETRY_BUDGET_MS;
  const retryState = opts.retryState ?? { notified: false };
  const sleep = opts.sleep ?? defaultSleep;
  const maxDelayMs = opts.maxDelayMs ?? 2000;
  let delayMs = opts.initialDelayMs ?? 150;

  const deadline = Date.now() + budgetMs;
  let attempt = 0;

  while (true) {
    const remainingMs = Math.max(0, deadline - Date.now());
    try {
      return await fn({ attempt, remainingMs });
    } catch (err) {
      if (!isConnectionError(err)) {
        throw err;
      }
      const leftMs = deadline - Date.now();
      if (leftMs <= 0) {
        throw err;
      }
      retryState.notified = true;
      const waitMs = Math.min(delayMs, leftMs);
      await sleep(waitMs);
      delayMs = Math.min(maxDelayMs, Math.max(delayMs + 50, Math.round(delayMs * 1.8)));
      attempt += 1;
    }
  }
}

export async function fetchWithRetry(url, init = {}, opts = {}) {
  return retryConnection(
    async ({ remainingMs }) => {
      const fetchFn = opts.fetch ?? fetch;
      const timeoutMs = opts.perAttemptTimeoutMs
        ? Math.min(opts.perAttemptTimeoutMs, Math.max(250, remainingMs || opts.perAttemptTimeoutMs))
        : undefined;
      if (!timeoutMs || init.signal) {
        return await fetchFn(url, init);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        return await fetchFn(url, { ...init, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    },
    opts,
  );
}
