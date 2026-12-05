import { VALID_LANE_KINDS, VALID_LANE_FLAGS, parseDurationToken, parseTimeVal } from './common.mjs';
import { makeDiagnostic, parseLaneBody } from './parse-lane.mjs';
import { parseXfMetaEntry, parseMaskMetaEntry, parseKeyMetaEntry } from './parse-meta.mjs';
import { parseFxLine } from './parse-fx.mjs';

export function parseTimelineFormat(text) {
  if (typeof text !== 'string') {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: 1,
          column: 1,
          rule: 'syntax_error',
          message: 'Timeline Format input must be a string.',
        }),
      ],
    };
  }

  const rawLines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const errors = [];

  // 1. Version header
  let idx = 0;
  while (idx < rawLines.length && rawLines[idx].trim() === '') idx += 1;
  if (idx >= rawLines.length) {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: 1,
          column: 1,
          rule: 'unsupported_tf_version',
          message: 'Expected "@tf 1".',
        }),
      ],
    };
  }

  const versionLine = rawLines[idx].trim();
  const verMatch = versionLine.match(/^@tf\s+(\S+)$/);
  if (!verMatch || verMatch[1] !== '1') {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: idx + 1,
          column: 1,
          rule: 'unsupported_tf_version',
          message: `Expected "@tf 1", got "${versionLine}".`,
        }),
      ],
    };
  }
  idx += 1;

  // 2. Project header
  while (idx < rawLines.length && (rawLines[idx].trim() === '' || rawLines[idx].trimStart().startsWith('#'))) {
    idx += 1;
  }
  if (idx >= rawLines.length || !rawLines[idx].startsWith('@project ')) {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: Math.min(idx + 1, rawLines.length),
          column: 1,
          rule: 'syntax_error',
          message: 'Expected "@project <slug> rev <N> fps <F> aspect <A>" header.',
        }),
      ],
    };
  }

  const projLine = rawLines[idx];
  const projLineNum = idx + 1;
  const projMatch = projLine.match(
    /^@project\s+([a-z0-9][a-z0-9_-]*)\s+rev\s+(\d+)\s+fps\s+(\d+(?:\.\d+)?)\s+aspect\s+(\d+:\d+)(?:\s+music\s+(locked|changed|unlocked)(?:\s+drop=([^\s]+))?)?(?:\s+duration\s+([^\s]+))?\s*$/,
  );
  if (!projMatch) {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: projLineNum,
          column: 1,
          elementId: 'project',
          rule: 'syntax_error',
          message: `Malformed @project header: "${projLine}".`,
        }),
      ],
    };
  }

  const fps = Number(projMatch[3]);
  const projectHeader = {
    slug: projMatch[1],
    rev: Number(projMatch[2]),
    revColumn: projLine.indexOf('rev ') + 5,
    fps,
    fpsColumn: projLine.indexOf('fps ') + 5,
    aspect: projMatch[4],
    aspectColumn: projLine.indexOf('aspect ') + 8,
    musicState: projMatch[5] || null,
    dropRef: projMatch[6] || null,
    durationSec: projMatch[7] ? parseDurationToken(projMatch[7], fps) : null,
    line: projLineNum,
    column: 1,
  };
  idx += 1;

  const ast = {
    version: 1,
    project: projectHeader,
    window: null,
    headerDetail: null,
    lanes: [],
    fx: [],
    destinations: [],
    metaBlocks: new Map(), // elemId -> [{ key, value, line, column }]
    comments: [],
  };

  let currentContext = null; // { kind: 'lane', lane } | { kind: 'meta', elemId } | { kind: 'fx', fx }

  for (; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    const lineNum = idx + 1;
    const trimmed = line.trim();

    if (trimmed === '') {
      continue;
    }

    // Read-only # comment line
    if (trimmed.startsWith('#')) {
      ast.comments.push({ line: lineNum, text: trimmed });
      // Extract optional # window a..b metadata header
      const winMatch = trimmed.match(/^#\s*window\s+(\S+?)\.\.([^\s,]+)/);
      if (winMatch && !ast.window) {
        const startSec = parseTimeVal(winMatch[1], fps);
        const endSec = parseTimeVal(winMatch[2], fps);
        if (startSec !== null && endSec !== null) {
          ast.window = {
            startStr: winMatch[1],
            endStr: winMatch[2],
            startSec,
            endSec,
            line: lineNum,
            column: line.indexOf('window') + 1,
          };
        }
      }
      const detMatch = trimmed.match(/\bdetail=(overview|cut|full)\b/);
      if (detMatch && !ast.headerDetail) {
        ast.headerDetail = detMatch[1];
      }
      continue;
    }

    // Indented 4-space meta line
    if (/^    \S/.test(line)) {
      const m = line.match(/^    ([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (!m) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 5,
            rule: 'syntax_error',
            message: `Malformed meta line "${trimmed}" (expected "    key: value").`,
          }),
        );
        continue;
      }
      if (!currentContext || (currentContext.kind !== 'meta' && currentContext.kind !== 'fx')) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 5,
            rule: 'syntax_error',
            message: `Meta line "${m[1]}" has no preceding element or FX header.`,
          }),
        );
        continue;
      }
      const entry = { key: m[1], value: m[2].trim(), line: lineNum, column: 5 };
      if (currentContext.kind === 'fx') {
        currentContext.fx.meta.push(entry);
      } else {
        const list = ast.metaBlocks.get(currentContext.elemId) || [];
        list.push(entry);
        ast.metaBlocks.set(currentContext.elemId, list);
      }
      continue;
    }

    // Indented 2-space meta block header: `  S01:`
    if (/^  \S/.test(line)) {
      const m = line.match(/^  ([A-Za-z0-9_./-]+):\s*$/);
      if (!m) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 3,
            rule: 'syntax_error',
            message: `Malformed meta block header "${trimmed}" (expected "  <elemId>:").`,
          }),
        );
        continue;
      }
      currentContext = { kind: 'meta', elemId: m[1] };
      if (!ast.metaBlocks.has(m[1])) {
        ast.metaBlocks.set(m[1], []);
      }
      continue;
    }

    // FX line
    if (/^FX\s*:/.test(line)) {
      const parsedFx = parseFxLine(line, lineNum, fps);
      if (parsedFx.error) {
        errors.push(parsedFx.error);
        currentContext = null;
      } else {
        ast.fx.push(parsedFx.node);
        currentContext = { kind: 'fx', fx: parsedFx.node };
      }
      continue;
    }

    // @dest line
    if (line.startsWith('@dest ')) {
      const dm = line.match(
        /^@dest\s+([A-Za-z0-9_./-]+)\s+(\d+:\d+)\s+(\d+)x(\d+)\s+(\d+(?:\.\d+)?)fps\s+(-?\d+(?:\.\d+)?)LUFS(?:\s+framing=([A-Za-z0-9_-]+))?\s*$/,
      );
      if (!dm) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 1,
            rule: 'syntax_error',
            message: `Malformed @dest line: "${trimmed}".`,
          }),
        );
      } else {
        ast.destinations.push({
          id: dm[1],
          aspect: dm[2],
          width: Number(dm[3]),
          height: Number(dm[4]),
          fps: Number(dm[5]),
          lufs: Number(dm[6]),
          framing: dm[7] || null,
          line: lineNum,
          column: 1,
        });
      }
      currentContext = null;
      continue;
    }

    // Lane header: <lane_id> <lane_kind> : |<body>| [flags]
    const laneMatch = line.match(
      /^([A-Za-z0-9_./-]+)\s+([A-Za-z0-9_-]+)\s*:\s*\|(.*)\|(?:\s+\[([^\]]*)\])?\s*$/,
    );
    if (!laneMatch) {
      // Check if it looks like a lane header with missing closing `|`
      const colPos = line.includes('|') ? line.indexOf('|') + 1 : 1;
      errors.push(
        makeDiagnostic({
          line: lineNum,
          column: colPos,
          rule: 'syntax_error',
          message: `Malformed lane or statement on line ${lineNum}: "${trimmed.slice(0, 60)}".`,
        }),
      );
      currentContext = null;
      continue;
    }

    const laneId = laneMatch[1];
    const laneKind = laneMatch[2];
    if (!VALID_LANE_KINDS.has(laneKind)) {
      errors.push(
        makeDiagnostic({
          line: lineNum,
          column: line.indexOf(laneKind) + 1,
          elementId: laneId,
          rule: 'syntax_error',
          message: `Unknown lane kind "${laneKind}" on lane "${laneId}".`,
        }),
      );
      currentContext = null;
      continue;
    }

    const flags = [];
    if (laneMatch[4] !== undefined) {
      const rawFlags = laneMatch[4]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const f of rawFlags) {
        if (!VALID_LANE_FLAGS.has(f)) {
          errors.push(
            makeDiagnostic({
              line: lineNum,
              column: line.lastIndexOf(f) + 1,
              elementId: laneId,
              rule: 'syntax_error',
              message: `Unknown lane flag "${f}" on lane "${laneId}".`,
            }),
          );
        } else {
          flags.push(f);
        }
      }
    }

    const bodyStartCol = line.indexOf('|') + 2;
    const parsedBody = parseLaneBody(laneMatch[3], lineNum, bodyStartCol, fps);
    if (parsedBody.error) {
      errors.push(parsedBody.error);
      currentContext = null;
      continue;
    }

    const laneNode = {
      laneId,
      laneKind: laneKind === 'music' ? 'audio' : laneKind,
      flags,
      leadingGap: parsedBody.leadingGap,
      trailingGap: parsedBody.trailingGap,
      items: parsedBody.items,
      separators: parsedBody.separators,
      line: lineNum,
      column: 1,
    };
    ast.lanes.push(laneNode);
    currentContext = { kind: 'lane', lane: laneNode };
  }

  // Validate generalized compositing meta lines (xf.*, mask.<n>.*, key.<prop>)
  // Enforces all 5 compositing refusal codes with exact (line, column, elementId, rule).
  for (const [elemId, entries] of ast.metaBlocks.entries()) {
    const maskMetaByIdx = new Map();
    for (const me of entries) {
      const { key, value, line, column } = me;
      if (key.startsWith('xf.')) {
        const res = parseXfMetaEntry(key, value, { line, column, elementId: elemId });
        if (res.error) errors.push(res.error);
      } else if (key.startsWith('mask.')) {
        const res = parseMaskMetaEntry(key, value, { line, column, elementId: elemId });
        if (res.error) {
          errors.push(res.error);
        } else {
          const rec = maskMetaByIdx.get(res.index) || { line, column };
          rec[res.field] = res.value;
          if (res.hasBezierHandles) {
            rec.hasBezierHandles = true;
            rec.pointsLine = line;
            rec.pointsCol = column;
          }
          maskMetaByIdx.set(res.index, rec);
        }
      } else if (key.startsWith('key.')) {
        const res = parseKeyMetaEntry(key, value, { line, column, elementId: elemId });
        if (res.error) errors.push(res.error);
      }
    }
    for (const [mIdx, rec] of maskMetaByIdx.entries()) {
      if (rec.shape === 'polygon' && rec.hasBezierHandles) {
        errors.push(
          makeDiagnostic({
            line: rec.pointsLine ?? rec.line,
            column: rec.pointsCol ?? rec.column,
            elementId: elemId,
            rule: 'invalid_mask_shape',
            status: 400,
            message: `Mask #${mIdx} shape "polygon" expects 2D "x,y" points, not 6-value bezier handles.`,
          }),
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, ast: null, errors };
  }
  return { ok: true, ast, errors: [] };
}

// ============================================================================
// Constraint Solver, Validation & Diff-to-Ops (`applyTimelineFormat`)
// ============================================================================
