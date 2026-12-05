import { COMPOSITING_PRESET_NAMES } from '../../src/shared/compositing-core.mjs';
import { VALID_FX_KINDS, VALID_PRESET_FX_KINDS, parseTimeVal } from './common.mjs';
import { makeDiagnostic, parseStrictNumber, tokenizeParenAware } from './parse-lane.mjs';

export function parseFxLine(line, lineNum, fps) {
  const headMatch = line.match(/^FX\s*:\s*([A-Za-z0-9_-]+)\(/);
  if (!headMatch) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: 1,
        rule: 'syntax_error',
        message: `Malformed FX line: "${line.trim()}".`,
      }),
    };
  }
  const kind = headMatch[1];
  const kindCol = line.indexOf(kind) + 1;
  const openIdx = line.indexOf('(');
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < line.length; i++) {
    if (line[i] === '(') depth += 1;
    else if (line[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: openIdx + 1,
        rule: 'syntax_error',
        message: `Unclosed parenthesis in FX line: "${line.trim()}".`,
      }),
    };
  }

  const trailing = line.slice(closeIdx + 1).trim();
  let fxId = null;
  if (trailing) {
    const idMatch = trailing.match(/^#([A-Za-z0-9_./-]+)$/);
    if (!idMatch) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: closeIdx + 2,
          rule: 'syntax_error',
          message: `Unexpected trailing tokens "${trailing}" on FX line.`,
        }),
      };
    }
    fxId = idMatch[1];
  }

  const inner = line.slice(openIdx + 1, closeIdx).trim();
  const parenCol = openIdx + 2;
  const tokRes = tokenizeParenAware(inner);
  if (tokRes.error) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: parenCol,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Malformed FX arguments "${inner}": ${tokRes.error}.`,
      }),
    };
  }
  const parts = tokRes.tokens;

  // Check compositing preset FX invocation:
  //   FX : reveal-diagonal(<clip> [start..end] [angle=45] [feather=14] [beats=3] [ease=inout])
  //   FX : split-2up(<clipA>,<clipB> [direction=tb|lr])
  //   FX : split-3up(<clipA>,<clipB>,<clipC> [direction=tb|lr])
  //   FX : preset(<presetName> <clip1>[,<clip2>...] [params...])
  //   FX : pip(<clip> [corner=br] [scale=0.32])  (without `upper>lower`)
  //   FX : reveal(<clip> [angle=45] [beats=3])   (without `upper>lower`)
  const isExplicitPreset = VALID_PRESET_FX_KINDS.has(kind);
  const isSingleClipPresetForm =
    (kind === 'pip' || kind === 'reveal') && parts.length >= 1 && !parts[0].includes('>');

  if (isExplicitPreset || isSingleClipPresetForm) {
    let presetName = kind === 'reveal' ? 'reveal-diagonal' : kind;
    let argStart = 0;
    if (kind === 'preset') {
      if (parts.length < 2) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: parenCol,
            elementId: fxId,
            rule: 'syntax_error',
            message: `FX preset requires "<presetName> <clipId...> [params]".`,
          }),
        };
      }
      presetName = parts[0];
      argStart = 1;
    }

    if (!COMPOSITING_PRESET_NAMES.includes(presetName)) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: kindCol,
          elementId: fxId,
          rule: 'invalid_fx_kind',
          message: `Unknown compositing preset "${presetName}" (expected ${COMPOSITING_PRESET_NAMES.join(', ')}).`,
        }),
      };
    }

    if (argStart >= parts.length) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: parenCol,
          elementId: fxId,
          rule: 'syntax_error',
          message: `FX preset "${presetName}" requires at least one target clip ID.`,
        }),
      };
    }

    const rawTargets = parts[argStart];
    const targetRefs = rawTargets.includes('>')
      ? rawTargets.split('>').filter(Boolean)
      : rawTargets.split(',').filter(Boolean);
    if (targetRefs.length === 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: parenCol,
          elementId: fxId,
          rule: 'syntax_error',
          message: `Invalid FX preset target "${rawTargets}".`,
        }),
      };
    }

    let startSec = null;
    let endSec = null;
    let k = argStart + 1;
    if (k < parts.length && parts[k].includes('..') && !parts[k].includes('=')) {
      const rm = parts[k].match(/^(.+)\.\.(.+)$/);
      if (rm) {
        const s = parseTimeVal(rm[1], fps);
        const e = parseTimeVal(rm[2], fps);
        if (s === null || e === null) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: line.indexOf(parts[k]) + 1,
              elementId: fxId,
              rule: 'syntax_error',
              message: `Invalid FX time range "${parts[k]}".`,
            }),
          };
        }
        startSec = s;
        endSec = e;
        k += 1;
      }
    }

    const params = {};
    for (; k < parts.length; k++) {
      const kv = parts[k];
      const eq = kv.indexOf('=');
      if (eq <= 0) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: line.indexOf(kv) + 1,
            elementId: fxId,
            rule: 'syntax_error',
            message: `Invalid FX preset param "${kv}" (expected key=value).`,
          }),
        };
      }
      const rawKey = kv.slice(0, eq);
      const rawVal = kv.slice(eq + 1).replace(/^"|"$/g, '');
      const key = rawKey === 'dir' ? 'direction' : rawKey;
      const num = parseStrictNumber(rawVal);
      params[key] =
        rawVal === 'true'
          ? true
          : rawVal === 'false'
            ? false
            : num !== null
              ? num
              : rawVal;
    }

    return {
      node: {
        type: 'fx_preset',
        id: fxId,
        presetName,
        targetRefs,
        startSec,
        endSec,
        params,
        meta: [],
        line: lineNum,
        column: 1,
      },
    };
  }

  if (!VALID_FX_KINDS.has(kind)) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: kindCol,
        elementId: fxId,
        rule: 'invalid_fx_kind',
        message: `Unsupported FX kind "${kind}" (expected blend, reveal, pip, or compositing preset).`,
      }),
    };
  }

  if (parts.length < 2 || !parts[0].includes('>')) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: parenCol,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Malformed FX arguments "${inner}" (expected "<upper>><lower> <start>..<end> [params]").`,
      }),
    };
  }

  const [upperRef, lowerRef] = parts[0].split('>');
  if (!upperRef || !lowerRef) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: parenCol,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Invalid FX lane/clip pair "${parts[0]}".`,
      }),
    };
  }

  const rangeMatch = parts[1].match(/^(.+)\.\.(.+)$/);
  if (!rangeMatch) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: line.indexOf(parts[1]) + 1,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Invalid FX time range "${parts[1]}" (expected "<start>..<end>").`,
      }),
    };
  }
  const startSec = parseTimeVal(rangeMatch[1], fps);
  const endSec = parseTimeVal(rangeMatch[2], fps);
  if (startSec === null || endSec === null) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: line.indexOf(parts[1]) + 1,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Invalid FX timestamps in "${parts[1]}".`,
      }),
    };
  }

  const params = {};
  for (let k = 2; k < parts.length; k++) {
    const kv = parts[k];
    const eq = kv.indexOf('=');
    if (eq <= 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: line.indexOf(kv) + 1,
          elementId: fxId,
          rule: 'syntax_error',
          message: `Invalid FX param "${kv}" (expected key=value).`,
        }),
      };
    }
    const rawKey = kv.slice(0, eq);
    const rawVal = kv.slice(eq + 1).replace(/^"|"$/g, '');
    const key = rawKey === 'dir' ? 'direction' : rawKey === 'band' ? 'bandWidth' : rawKey;
    const num = Number(rawVal);
    params[key] =
      rawVal === 'true'
        ? true
        : rawVal === 'false'
          ? false
          : rawVal !== '' && !Number.isNaN(num) && /^-?\d+(?:\.\d+)?$/.test(rawVal)
            ? num
            : rawVal;
  }

  return {
    node: {
      type: 'fx',
      id: fxId,
      kind,
      upperRef,
      lowerRef,
      startSec,
      endSec,
      params,
      meta: [],
      line: lineNum,
      column: 1,
    },
  };
}
