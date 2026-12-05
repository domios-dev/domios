import { VALID_TRANS_TYPES, VALID_TRANS_DIRS, parseDurationToken, parseTimeVal } from './common.mjs';

export function makeDiagnostic({ line, column, elementId = null, rule, code = null, status = 400, message }) {
  return {
    line,
    column,
    elementId,
    rule,
    code: code || rule,
    status,
    message,
  };
}

export function parseElementBoxContent(content, lineNum, boxColStart, fps) {
  const trimmed = content.trim();
  const leadOffset = content.indexOf(trimmed);
  const contentCol = boxColStart + 1 + Math.max(0, leadOffset);

  if (!trimmed) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: boxColStart,
        rule: 'syntax_error',
        message: 'Empty element box "[]".',
      }),
    };
  }

  // Check merged run: [12 clips 0:41..0:58 avg 1.4s id=run_V1_01]
  const mergedMatch = trimmed.match(
    /^(\d+)\s+clips\s+(\S+)\.\.(\S+)\s+avg\s+(\S+)(?:\s+id=([^\s\]]+))?$/,
  );
  if (mergedMatch) {
    const count = Number(mergedMatch[1]);
    const startSec = parseTimeVal(mergedMatch[2], fps);
    const endSec = parseTimeVal(mergedMatch[3], fps);
    const avgSec = parseDurationToken(mergedMatch[4], fps);
    if (startSec === null || endSec === null || avgSec === null) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: contentCol,
          elementId: mergedMatch[5] || null,
          rule: 'syntax_error',
          message: `Malformed merged run time/duration in "[${trimmed}]".`,
        }),
      };
    }
    return {
      node: {
        type: 'merged_run',
        count,
        startStr: mergedMatch[2],
        endStr: mergedMatch[3],
        startSec,
        endSec,
        avgSec,
        id: mergedMatch[5] || null,
        line: lineNum,
        column: boxColStart,
        raw: trimmed,
      },
    };
  }

  // Tokenize inside element box preserving parenthesized constraints `(...)`
  const tokens = [];
  let i = 0;
  while (i < content.length) {
    while (i < content.length && /\s/.test(content[i])) i += 1;
    if (i >= content.length) break;
    const tokStart = i;
    if (content[i] === '(') {
      let depth = 1;
      i += 1;
      while (i < content.length && depth > 0) {
        if (content[i] === '(') depth += 1;
        else if (content[i] === ')') depth -= 1;
        i += 1;
      }
      if (depth !== 0) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: boxColStart + 1 + tokStart,
            rule: 'syntax_error',
            message: `Unclosed constraint parenthesis in "[${trimmed}]".`,
          }),
        };
      }
      tokens.push({ text: content.slice(tokStart, i), col: boxColStart + 1 + tokStart });
    } else {
      while (i < content.length && !/\s/.test(content[i])) i += 1;
      tokens.push({ text: content.slice(tokStart, i), col: boxColStart + 1 + tokStart });
    }
  }

  if (tokens.length < 2) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: boxColStart,
        elementId: tokens[0]?.text || null,
        rule: 'syntax_error',
        message: `Element box "[${trimmed}]" must contain an id and a duration.`,
      }),
    };
  }

  const elemId = tokens[0].text;
  if (!/^[A-Za-z0-9_./-]+$/.test(elemId)) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: tokens[0].col,
        elementId: elemId,
        rule: 'syntax_error',
        message: `Invalid element ID "${elemId}".`,
      }),
    };
  }

  // Find the duration token (either tokens[1] or tokens[2] if tokens[1] is elem_tag)
  let durIdx = -1;
  let durationSec = null;
  let tag = null;

  const tryDur1 = parseDurationToken(tokens[1].text, fps);
  if (tryDur1 !== null) {
    durIdx = 1;
    durationSec = tryDur1;
  } else if (tokens.length >= 3) {
    const tryDur2 = parseDurationToken(tokens[2].text, fps);
    if (tryDur2 !== null) {
      tag = tokens[1].text;
      durIdx = 2;
      durationSec = tryDur2;
    }
  }

  if (durIdx < 0 || durationSec === null || durationSec <= 0) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: tokens[1].col,
        elementId: elemId,
        rule: 'syntax_error',
        message: `Missing or invalid duration in element "${elemId}".`,
      }),
    };
  }

  const modifiers = [];
  let anchor = null;
  const constraints = [];
  let duck = null;
  let speed = null;
  const statusTokens = [];
  if (tag && tag.startsWith('!')) {
    statusTokens.push({ value: tag.slice(1), line: lineNum, column: tokens[1].col });
  }

  for (let t = durIdx + 1; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.text.startsWith('@')) {
      const ref = tok.text.slice(1);
      if (!ref) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: tok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Empty anchor "@" on element "${elemId}".`,
          }),
        };
      }
      anchor = { ref, line: lineNum, column: tok.col };
      modifiers.push({ type: 'anchor', ...anchor });
    } else if (tok.text.startsWith('(') && tok.text.endsWith(')')) {
      const inner = tok.text.slice(1, -1).trim();
      if (!inner) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: tok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Empty constraint "()" on element "${elemId}".`,
          }),
        };
      }
      const exprParts = inner.split(',').map((s) => s.trim());
      for (const ep of exprParts) {
        const cm = ep.match(/^(>=|<=|=)(.+)$/);
        if (!cm) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: tok.col,
              elementId: elemId,
              rule: 'syntax_error',
              message: `Invalid constraint expression "${ep}" on element "${elemId}".`,
            }),
          };
        }
        const op = cm[1];
        const valRaw = cm[2].trim();
        const durVal = parseDurationToken(valRaw, fps);
        const expr = {
          op,
          rawValue: valRaw,
          durationSec: durVal,
          refElemId: durVal === null ? valRaw : null,
          line: lineNum,
          column: tok.col,
        };
        constraints.push(expr);
      }
      modifiers.push({ type: 'constraint', exprs: constraints, line: lineNum, column: tok.col });
    } else if (tok.text === 'duck') {
      const nextTok = tokens[t + 1];
      if (!nextTok) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: tok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Expected "<dB><<lane>" after "duck" on element "${elemId}".`,
          }),
        };
      }
      const dm = nextTok.text.match(/^(-?\d+(?:\.\d+)?)dB<([A-Za-z0-9_./-]+)$/);
      if (!dm) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: nextTok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Invalid duck specification "${nextTok.text}" on element "${elemId}" (expected e.g. -12dB<V1).`,
          }),
        };
      }
      duck = {
        targetDb: Number(dm[1]),
        triggerLane: dm[2],
        line: lineNum,
        column: tok.col,
        laneColumn: nextTok.col + nextTok.text.indexOf('<') + 1,
      };
      modifiers.push({ type: 'duck', ...duck });
      t += 1;
    } else if (/^(\d+(?:\.\d+)?|\.\d+)x(!)?$/.test(tok.text)) {
      const sm = tok.text.match(/^(\d+(?:\.\d+)?|\.\d+)x(!)?$/);
      speed = {
        value: Number(sm[1]),
        locked: Boolean(sm[2]),
        line: lineNum,
        column: tok.col,
      };
      modifiers.push({ type: 'speed', ...speed });
    } else if (tok.text.startsWith('!') && tok.text.length > 1) {
      statusTokens.push({ value: tok.text.slice(1), line: lineNum, column: tok.col });
      modifiers.push({ type: 'status', value: tok.text.slice(1), line: lineNum, column: tok.col });
    } else {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: tok.col,
          elementId: elemId,
          rule: 'syntax_error',
          message: `Unexpected modifier token "${tok.text}" in element "${elemId}".`,
        }),
      };
    }
  }

  return {
    node: {
      type: 'element',
      id: elemId,
      tag,
      durationSec,
      rawDuration: tokens[durIdx].text,
      anchor,
      constraints,
      duck,
      speed,
      statusTokens,
      modifiers,
      line: lineNum,
      column: boxColStart,
      durColumn: tokens[durIdx].col,
    },
  };
}

export function parseLaneBody(bodyStr, lineNum, bodyStartCol, fps) {
  const items = [];
  const separators = [];
  let leadingGap = null;
  let trailingGap = null;

  let i = 0;
  const len = bodyStr.length;
  const skipWs = () => {
    while (i < len && /\s/.test(bodyStr[i])) i += 1;
  };

  skipWs();
  // Optional leading gap: -<dur>-
  if (i < len && bodyStr[i] === '-') {
    const startCol = bodyStartCol + i;
    const endDash = bodyStr.indexOf('-', i + 1);
    if (endDash < 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: startCol,
          rule: 'syntax_error',
          message: 'Unclosed leading gap marker "-".',
        }),
      };
    }
    const durRaw = bodyStr.slice(i + 1, endDash).trim();
    const durSec = parseDurationToken(durRaw, fps);
    if (durSec === null) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: startCol,
          rule: 'syntax_error',
          message: `Invalid leading gap duration "-${durRaw}-".`,
        }),
      };
    }
    leadingGap = { durationSec: durSec, raw: durRaw, line: lineNum, column: startCol };
    i = endDash + 1;
  }

  while (i < len) {
    skipWs();
    if (i >= len) break;

    // If we already parsed an item, check separator or trailing gap
    if (items.length > 0) {
      if (bodyStr[i] === '-') {
        const startCol = bodyStartCol + i;
        const endDash = bodyStr.indexOf('-', i + 1);
        if (endDash < 0) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: 'Unclosed gap marker "-".',
            }),
          };
        }
        const durRaw = bodyStr.slice(i + 1, endDash).trim();
        const durSec = parseDurationToken(durRaw, fps);
        if (durSec === null) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid gap duration "-${durRaw}-".`,
            }),
          };
        }
        i = endDash + 1;
        skipWs();
        if (i >= len) {
          trailingGap = { durationSec: durSec, raw: durRaw, line: lineNum, column: startCol };
          break;
        }
        separators.push({ type: 'gap', durationSec: durSec, raw: durRaw, line: lineNum, column: startCol });
      } else if (bodyStr[i] === '~') {
        const startCol = bodyStartCol + i;
        const endTilde = bodyStr.indexOf('~', i + 1);
        if (endTilde < 0) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: 'Unclosed transition marker "~".',
            }),
          };
        }
        const inner = bodyStr.slice(i + 1, endTilde).trim();
        const tParts = inner.split(/\s+/).filter(Boolean);
        if (tParts.length < 2 || tParts.length > 3) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid transition "~${inner}~" (expected "~<type> <dur> [dir]~").`,
            }),
          };
        }
        const tType = tParts[0];
        if (!VALID_TRANS_TYPES.has(tType)) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol + 1,
              rule: 'syntax_error',
              message: `Unknown transition type "${tType}".`,
            }),
          };
        }
        const tDur = parseDurationToken(tParts[1], fps);
        if (tDur === null || tDur <= 0) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid transition duration "${tParts[1]}".`,
            }),
          };
        }
        const tDir = tParts[2] || undefined;
        if (tDir && !VALID_TRANS_DIRS.has(tDir)) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid transition direction "${tDir}".`,
            }),
          };
        }
        separators.push({
          type: 'transition',
          transType: tType === 'xfade' ? 'crossfade' : tType,
          durationSec: tDur,
          direction: tDir,
          line: lineNum,
          column: startCol,
        });
        i = endTilde + 1;
        skipWs();
      } else if (bodyStr[i] === '[') {
        separators.push({ type: 'adjacency', durationSec: 0, line: lineNum, column: bodyStartCol + i });
      } else {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: bodyStartCol + i,
            rule: 'syntax_error',
            message: `Unexpected character "${bodyStr[i]}" between lane elements.`,
          }),
        };
      }
    }

    skipWs();
    if (i >= len) break;

    if (bodyStr[i] !== '[') {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: bodyStartCol + i,
          rule: 'syntax_error',
          message: `Expected "[" to start lane element, got "${bodyStr[i]}".`,
        }),
      };
    }

    const boxCol = bodyStartCol + i;
    const closeIdx = bodyStr.indexOf(']', i + 1);
    if (closeIdx < 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: boxCol,
          rule: 'syntax_error',
          message: `Unclosed element bracket near "${bodyStr.slice(i, Math.min(len, i + 30))}".`,
        }),
      };
    }
    const innerContent = bodyStr.slice(i + 1, closeIdx);
    const parsedBox = parseElementBoxContent(innerContent, lineNum, boxCol, fps);
    if (parsedBox.error) return { error: parsedBox.error };
    items.push(parsedBox.node);
    i = closeIdx + 1;
  }

  return { leadingGap, trailingGap, items, separators };
}

// ============================================================================
// Generalized Compositing Meta Parsers & Validators (xf.*, mask.<n>.*, key.*)
// ============================================================================

export function parseStrictNumber(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function parseUnitNumber(raw, unitSuffix) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const re = new RegExp(`^([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+))(?:${unitSuffix})?$`, 'i');
  const m = s.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function tokenizeParenAware(str) {
  const tokens = [];
  let i = 0;
  const len = str.length;
  while (i < len) {
    while (i < len && /\s/.test(str[i])) i += 1;
    if (i >= len) break;
    const start = i;
    let depth = 0;
    while (i < len) {
      const ch = str[i];
      if (ch === '(') {
        depth += 1;
        i += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth < 0) return { error: 'Unmatched closing parenthesis ")"' };
        i += 1;
      } else if (depth === 0 && /\s/.test(ch)) {
        break;
      } else {
        i += 1;
      }
    }
    if (depth !== 0) return { error: 'Unclosed parenthesis "("' };
    tokens.push(str.slice(start, i));
  }
  return { tokens };
}
