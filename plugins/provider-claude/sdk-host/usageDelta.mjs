const ZERO_TOKENS = { rawInput: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function nonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function nonNegCostMicros(usd) {
  return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 1e6) : undefined;
}

function addOpt(a, b) {
  if (a !== undefined && b !== undefined) return a + b;
  return a !== undefined ? a : b;
}

function addTokens(a, b) {
  return {
    rawInput: a.rawInput + b.rawInput,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

function toWireUsage(tokens, costMicros, windowTokens = 0) {
  return {
    input_tokens: Math.max(0, tokens.rawInput + tokens.cacheRead + tokens.cacheWrite),
    output_tokens: Math.max(0, tokens.output),
    cache_read_tokens: Math.max(0, tokens.cacheRead),
    cache_write_tokens: Math.max(0, tokens.cacheWrite),
    ...(costMicros !== undefined ? { cost_micros: costMicros } : {}),
    ...(windowTokens > 0 ? { window_tokens: windowTokens } : {}),
  };
}

function parseTurnFloor(fallbackUsage) {
  if (!fallbackUsage || typeof fallbackUsage !== "object") return null;
  const hasAny =
    typeof fallbackUsage.input_tokens === "number"
    || typeof fallbackUsage.output_tokens === "number"
    || typeof fallbackUsage.cache_read_input_tokens === "number"
    || typeof fallbackUsage.cache_creation_input_tokens === "number";
  if (!hasAny) return null;
  return {
    rawInput: nonNegInt(fallbackUsage.input_tokens),
    output: nonNegInt(fallbackUsage.output_tokens),
    cacheRead: nonNegInt(fallbackUsage.cache_read_input_tokens),
    cacheWrite: nonNegInt(fallbackUsage.cache_creation_input_tokens),
  };
}

/**
 * Extracts raw usage counters from a Claude SDK `result` frame.
 * Claude CLI's CostTracker restores `modelUsage` and `total_cost_usd` across `--resume`
 * and accumulates them across turns, while `fallbackUsage` (`msg.usage`) is per-result main-loop usage.
 */
export function extractObservedResultUsage(modelUsage, fallbackUsage, totalCostUsd) {
  const byModel = modelUsage && typeof modelUsage === "object" && !Array.isArray(modelUsage)
    ? Object.entries(modelUsage)
    : [];
  let rawInput = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let modelCost = 0;
  let sawModelCost = false;
  let windowTokens = 0;
  let fromModelUsage = false;

  if (byModel.length > 0) {
    fromModelUsage = true;
    for (const [, entry] of byModel) {
      if (!entry || typeof entry !== "object") continue;
      rawInput += Number(entry.inputTokens) || 0;
      output += Number(entry.outputTokens) || 0;
      cacheRead += Number(entry.cacheReadInputTokens) || 0;
      cacheWrite += Number(entry.cacheCreationInputTokens) || 0;
      if (typeof entry.costUSD === "number" && Number.isFinite(entry.costUSD) && entry.costUSD >= 0) {
        modelCost += entry.costUSD;
        sawModelCost = true;
      }
      if (typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > windowTokens) {
        windowTokens = Math.round(entry.contextWindow);
      }
    }
  } else if (fallbackUsage && typeof fallbackUsage === "object") {
    rawInput = Number(fallbackUsage.input_tokens) || 0;
    output = Number(fallbackUsage.output_tokens) || 0;
    cacheRead = Number(fallbackUsage.cache_read_input_tokens) || 0;
    cacheWrite = Number(fallbackUsage.cache_creation_input_tokens) || 0;
  } else {
    return null;
  }

  const costMicros = nonNegCostMicros(totalCostUsd) ?? (sawModelCost ? nonNegCostMicros(modelCost) : undefined);

  return {
    fromModelUsage,
    rawInput: Math.max(0, Math.round(rawInput)),
    output: Math.max(0, Math.round(output)),
    cacheRead: Math.max(0, Math.round(cacheRead)),
    cacheWrite: Math.max(0, Math.round(cacheWrite)),
    costMicros,
    windowTokens,
    turnFloor: fromModelUsage ? parseTurnFloor(fallbackUsage) : null,
  };
}

/**
 * Converts a Claude SDK `result` frame's cumulative `modelUsage`/`total_cost_usd`
 * into a per-turn delta for `usage/updated` (runtime_turn accounting) plus true
 * session-cumulative totals.
 *
 * - On a persisted session (`resumedWithoutBaseline: true`) whose first post-resume
 *   result has no in-memory baseline, Claude CLI's restored cumulative `modelUsage`
 *   and `total_cost_usd` include prior turns: anchor the baseline on `observed` and
 *   emit only this turn's `msg.usage` floor (omitting historical cost from the turn delta)
 *   so prior history is never re-emitted as one turn's spend.
 * - Across held mid-turn results in the same Domios turn, `priorTurnFallback` accumulates
 *   per-result `msg.usage` so `projections.rs`'s `max_token_usage` per `responseId` keeps
 *   the sum `u1 + u2` rather than `max(u1, u2)`.
 */
export function advanceSessionUsage(
  previousState,
  { modelUsage, usage, totalCostUsd },
  { resumedWithoutBaseline = false, priorTurnFallback = null } = {},
) {
  const observed = extractObservedResultUsage(modelUsage, usage, totalCostUsd);
  if (!observed) return null;

  const prevModel = previousState?.lastModelTokens ?? null;
  const prevCostMicros = previousState?.lastCostMicros;
  const prevTotal = previousState?.sessionTotal ?? { ...ZERO_TOKENS, costMicros: undefined };
  const observedTokens = {
    rawInput: observed.rawInput,
    output: observed.output,
    cacheRead: observed.cacheRead,
    cacheWrite: observed.cacheWrite,
  };

  let deltaTokens;
  let tokensReset = false;
  let nextModelTokens = prevModel;
  let nextTurnFallback = priorTurnFallback;
  let anchoredResumedBaseline = false;

  if (!observed.fromModelUsage) {
    deltaTokens = priorTurnFallback ? addTokens(priorTurnFallback, observedTokens) : observedTokens;
    nextTurnFallback = deltaTokens;
  } else {
    nextModelTokens = observedTokens;
    if (!prevModel && resumedWithoutBaseline) {
      anchoredResumedBaseline = true;
      const floor = observed.turnFloor ?? ZERO_TOKENS;
      deltaTokens = priorTurnFallback ? addTokens(priorTurnFallback, floor) : floor;
      nextTurnFallback = deltaTokens;
    } else if (!prevModel) {
      deltaTokens = observedTokens;
    } else {
      const monotonic =
        observed.rawInput >= prevModel.rawInput
        && observed.output >= prevModel.output
        && observed.cacheRead >= prevModel.cacheRead
        && observed.cacheWrite >= prevModel.cacheWrite;
      const costMonotonic =
        prevCostMicros === undefined
        || observed.costMicros === undefined
        || observed.costMicros >= prevCostMicros;
      const cand = monotonic
        ? {
            rawInput: observed.rawInput - prevModel.rawInput,
            output: observed.output - prevModel.output,
            cacheRead: observed.cacheRead - prevModel.cacheRead,
            cacheWrite: observed.cacheWrite - prevModel.cacheWrite,
          }
        : null;
      const floor = observed.turnFloor;
      const satisfiesFloor = cand !== null && (
        floor === null
        || (
          cand.rawInput >= floor.rawInput
          && cand.output >= floor.output
          && cand.cacheRead >= floor.cacheRead
          && cand.cacheWrite >= floor.cacheWrite
        )
      );
      if (cand !== null && costMonotonic && satisfiesFloor) {
        deltaTokens = cand;
      } else {
        tokensReset = true;
        deltaTokens = observedTokens;
      }
    }
  }

  let deltaCostMicros;
  let nextCostMicros = prevCostMicros;
  if (observed.costMicros !== undefined) {
    if (anchoredResumedBaseline || (prevCostMicros === undefined && resumedWithoutBaseline)) {
      // Restored total_cost_usd includes prior turns; anchor without emitting historical spend as one turn.
      deltaCostMicros = undefined;
    } else if (prevCostMicros === undefined || tokensReset || observed.costMicros < prevCostMicros) {
      deltaCostMicros = observed.costMicros;
    } else {
      deltaCostMicros = observed.costMicros - prevCostMicros;
    }
    nextCostMicros = observed.costMicros;
  }

  const sessionTotal = anchoredResumedBaseline
    ? { ...observedTokens, costMicros: observed.costMicros }
    : {
        ...addTokens(prevTotal, deltaTokens),
        costMicros: prevCostMicros === undefined && resumedWithoutBaseline
          ? observed.costMicros
          : addOpt(prevTotal.costMicros, deltaCostMicros),
      };

  return {
    turnDelta: toWireUsage(deltaTokens, deltaCostMicros, observed.windowTokens),
    turnDeltaCostUsd: deltaCostMicros !== undefined ? deltaCostMicros / 1e6 : null,
    sessionTotals: toWireUsage(sessionTotal, sessionTotal.costMicros, observed.windowTokens),
    nextTurnFallback,
    nextState: {
      lastModelTokens: nextModelTokens,
      lastCostMicros: nextCostMicros,
      sessionTotal,
    },
  };
}
