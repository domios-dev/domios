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
 * `modelUsage` and `totalCostUsd` are cumulative per process/restored session,
 * while `fallbackUsage` (`msg.usage`) is per-turn main-loop usage.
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
 * session-cumulative totals. Handles process restarts (both restored and fresh
 * zeroed counters), `/clear`, compactions, and mid-turn held results.
 */
export function advanceSessionUsage(previousState, { modelUsage, usage, totalCostUsd }) {
  const observed = extractObservedResultUsage(modelUsage, usage, totalCostUsd);
  if (!observed) return null;

  const prevModel = previousState?.lastModelTokens ?? null;
  const prevCostMicros = previousState?.lastCostMicros;
  const prevTotal = previousState?.sessionTotal ?? {
    rawInput: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costMicros: undefined,
  };

  let deltaTokens;
  let tokensReset = false;
  let nextModelTokens = prevModel;

  if (!observed.fromModelUsage) {
    deltaTokens = {
      rawInput: observed.rawInput,
      output: observed.output,
      cacheRead: observed.cacheRead,
      cacheWrite: observed.cacheWrite,
    };
  } else {
    nextModelTokens = {
      rawInput: observed.rawInput,
      output: observed.output,
      cacheRead: observed.cacheRead,
      cacheWrite: observed.cacheWrite,
    };
    if (!prevModel) {
      deltaTokens = { ...nextModelTokens };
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
        deltaTokens = { ...nextModelTokens };
      }
    }
  }

  let deltaCostMicros;
  let nextCostMicros = prevCostMicros;
  if (observed.costMicros !== undefined) {
    if (prevCostMicros === undefined || tokensReset || observed.costMicros < prevCostMicros) {
      deltaCostMicros = observed.costMicros;
    } else {
      deltaCostMicros = observed.costMicros - prevCostMicros;
    }
    nextCostMicros = observed.costMicros;
  }

  const sessionTotal = {
    rawInput: prevTotal.rawInput + deltaTokens.rawInput,
    output: prevTotal.output + deltaTokens.output,
    cacheRead: prevTotal.cacheRead + deltaTokens.cacheRead,
    cacheWrite: prevTotal.cacheWrite + deltaTokens.cacheWrite,
    costMicros: addOpt(prevTotal.costMicros, deltaCostMicros),
  };

  return {
    turnDelta: toWireUsage(deltaTokens, deltaCostMicros, observed.windowTokens),
    turnDeltaCostUsd: deltaCostMicros !== undefined ? deltaCostMicros / 1e6 : null,
    sessionTotals: toWireUsage(sessionTotal, sessionTotal.costMicros, observed.windowTokens),
    nextState: {
      lastModelTokens: nextModelTokens,
      lastCostMicros: nextCostMicros,
      sessionTotal,
    },
  };
}
