import { makeRpcNotification } from "./protocol.mjs";
import { withTimeout } from "./reusableQuery.mjs";

const USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";
const REFRESH_INTERVAL_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
const WEEK_MINUTES = 10_080;
const MAX_WINDOWS = 6;

export function supportsPlanUsage(queryHandle) {
  return typeof queryHandle?.[USAGE_METHOD] === "function";
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Utilization here is already 0-100, unlike the fraction a rate_limit_event carries. */
function planWindow(window, raw, windowMinutes, now) {
  if (!isRecord(raw) || typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization) || raw.utilization < 0) {
    return null;
  }
  const resetsAt = typeof raw.resets_at === "string" ? Date.parse(raw.resets_at) : NaN;
  if (resetsAt <= now) return null;
  return {
    window,
    usedPercent: Math.min(100, raw.utilization),
    ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
    windowMinutes,
  };
}

/** Null means the reply does not have the pinned shape; an empty list means nothing was reported. */
export function mapPlanUsage(reply, now = Date.now()) {
  if (!isRecord(reply) || typeof reply.rate_limits_available !== "boolean") return null;
  if (!reply.rate_limits_available || reply.rate_limits === null) return [];
  if (!isRecord(reply.rate_limits)) return null;
  const limits = reply.rate_limits;
  const scoped = (Array.isArray(limits.model_scoped) ? limits.model_scoped : []).flatMap((raw) => {
    const name = typeof raw?.display_name === "string"
      ? raw.display_name.replace(/\p{Cc}/gu, " ").trim().slice(0, 64)
      : "";
    return name ? [[name, raw]] : [];
  });
  const taken = new Set();
  const models = [...scoped, ["Opus", limits.seven_day_opus], ["Sonnet", limits.seven_day_sonnet]]
    .map(([name, raw]) => planWindow(`model:${name}`, raw, WEEK_MINUTES, now))
    .filter((entry) => {
      const key = entry?.window.toLowerCase();
      if (!key || taken.has(key)) return false;
      taken.add(key);
      return true;
    });
  return [
    planWindow("primary", limits.five_hour, 300, now),
    planWindow("secondary", limits.seven_day, WEEK_MINUTES, now),
    ...models,
  ].filter(Boolean).slice(0, MAX_WINDOWS);
}

/** Reads plan limits over the live query's control channel; a read never sends a prompt. */
export function createPlanUsageReader({ emit, now = Date.now, timeoutMs = READ_TIMEOUT_MS }) {
  let inFlight = false;
  let lastStartedAt = null;

  return async function refreshPlanUsage({ queryHandle, applies, currentThreadId }) {
    if (!applies || inFlight) return;
    const startedAt = now();
    if (lastStartedAt !== null && startedAt - lastStartedAt < REFRESH_INTERVAL_MS) return;
    inFlight = true;
    lastStartedAt = startedAt;
    let failure = null;
    try {
      if (!supportsPlanUsage(queryHandle)) {
        failure = "not supported by this SDK";
      } else {
        // Without skipBehaviors the CLI scans every local transcript.
        const reply = await withTimeout(queryHandle[USAGE_METHOD]({ skipBehaviors: true }), timeoutMs, "Plan usage read");
        const rateLimits = mapPlanUsage(reply, now());
        const threadId = currentThreadId();
        if (rateLimits === null) failure = "unexpected reply";
        else if (threadId && rateLimits.length > 0) {
          emit(makeRpcNotification("rateLimits/updated", { threadId, rateLimits }));
        }
      }
    } catch (error) {
      failure = error instanceof Error && /timed out/.test(error.message) ? "timed out" : "read failed";
    } finally {
      inFlight = false;
    }
    if (failure && currentThreadId()) {
      emit(makeRpcNotification("host/debug", { message: `Plan usage: ${failure}` }));
    }
  };
}
