import { HttpError } from '../projects.mjs';
import { EPS, DEFAULT_MAX_LINES, DEFAULT_MAX_CHARS, roundSec, formatGapNum, formatTimecode, parseDurationToken, parseTimeVal, parseRangeSpec } from './common.mjs';
import { buildLaneMap, buildElementIndex, resolveMusicState, getProjectTotalDuration } from './model.mjs';
import { formatElementBox, formatTransitionToken, normalizeFieldFilters, formatFxLine } from './print-elements.mjs';
import { collectAllElements, renderDocumentSlice, buildPaginationPartitions } from './print-layout.mjs';

export function printTimelineFormat(project, options = {}) {
  const fps = project?.metadata?.fps || 24;
  const requestedDetail = ['overview', 'cut', 'full'].includes(options.detail)
    ? options.detail
    : 'cut';
  const maxLines =
    options.maxLines === 0 || options.maxLines === Infinity
      ? Number.MAX_SAFE_INTEGER
      : Math.max(8, Number(options.maxLines ?? DEFAULT_MAX_LINES));
  const maxChars =
    options.maxChars === 0 || options.maxChars === Infinity
      ? Number.MAX_SAFE_INTEGER
      : Math.max(256, Number(options.maxChars ?? DEFAULT_MAX_CHARS));

  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const activeCommentClipIds = new Set(
    (project?.comments || [])
      .filter((c) => c.status !== 'resolved' && c.clipId)
      .map((c) => c.clipId),
  );
  const fieldFilter = normalizeFieldFilters(options.fields);
  const totalDuration = getProjectTotalDuration(project);

  let focusLaneAlias = null;
  if (options.lane) {
    const resolved = laneMap.resolveLane(options.lane);
    if (!resolved) {
      const available = laneMap.lanes.map((l) => l.alias).join(', ');
      throw new HttpError(
        404,
        `Lane "${options.lane}" not found (available: ${available}).`,
        'unknown_lane',
        { rule: 'unknown_lane', elementId: options.lane },
      );
    }
    focusLaneAlias = resolved.alias;
  }

  const expandAll = options.expand === true || options.expand === 'true' || options.expand === 'all';
  const expandIds = new Set(
    typeof options.expand === 'string' && !expandAll
      ? options.expand
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(options.expand)
        ? options.expand
        : [],
  );

  // Include captions unless pure overview without C1 focus
  const includeCaptions =
    requestedDetail !== 'overview' || focusLaneAlias === 'C1' || Boolean(options.includeCaptions);
  const allElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions });

  // Window filtering (--range or --around + --span)
  let windowRange = null;
  if (options.range) {
    windowRange = parseRangeSpec(options.range, fps);
    if (!windowRange) {
      throw new HttpError(400, `Invalid range "${options.range}".`, 'syntax_error');
    }
  } else if (options.around !== undefined && options.around !== null && options.around !== '') {
    const spanSec =
      options.spanSec !== undefined
        ? Number(options.spanSec)
        : options.span !== undefined
          ? parseDurationToken(String(options.span), fps) ?? Number(options.span)
          : 30;
    const safeSpan = Number.isFinite(spanSec) && spanSec > 0 ? spanSec : 30;
    let centerSec = null;
    const clip = elemIndex.findClip(String(options.around));
    if (clip) {
      centerSec = clip.startSec + clip.durationSec / 2;
    } else if (elemIndex.cueById.has(String(options.around))) {
      const { cue } = elemIndex.cueById.get(String(options.around));
      centerSec = (cue.startSec + cue.endSec) / 2;
    } else {
      centerSec = parseTimeVal(String(options.around), fps);
    }
    if (centerSec === null) {
      throw new HttpError(
        404,
        `Element or time "${options.around}" not found for --around.`,
        'unknown_id',
        { rule: 'unknown_id', elementId: String(options.around) },
      );
    }
    const startSec = roundSec(Math.max(0, centerSec - safeSpan / 2));
    const endSec = roundSec(startSec + safeSpan);
    windowRange = { startSec, endSec };
  }

  let candidateElements = allElements;
  if (windowRange) {
    candidateElements = allElements.filter(
      (el) => el.endSec >= windowRange.startSec - EPS && el.startSec <= windowRange.endSec + EPS,
    );
  }

  const requestedPage =
    options.page !== undefined && options.page !== null && options.page !== ''
      ? Math.max(1, Math.floor(Number(options.page)))
      : null;

  // Explicit --page N: use deterministic exact-once partitioning directly
  if (requestedPage !== null) {
    const partitions = buildPaginationPartitions({
      allElements: candidateElements,
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      totalDuration,
      detail: requestedDetail,
      focusLaneAlias,
      fieldFilter,
      tightMerge: false,
      expandAll,
      expandIds,
      studioConfig: options.studioConfig,
      maxLines,
      maxChars,
      degradedNote: null,
    });

    const totalPages = partitions.length;
    const clampedPage = Math.min(requestedPage, totalPages);
    const part = partitions[clampedPage - 1];
    const detailArg = part.detail !== 'cut' ? ` --detail ${part.detail}` : '';
    const pageInfo = {
      page: clampedPage,
      totalPages,
      nextCmd:
        clampedPage < totalPages ? `vs timeline --page ${clampedPage + 1}${detailArg}` : null,
      prevCmd: clampedPage > 1 ? `vs timeline --page ${clampedPage - 1}${detailArg}` : null,
    };

    const rendered = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      sliceElements: part.elements,
      totalElementsCount: allElements.length,
      totalDuration,
      detail: part.detail,
      focusLaneAlias,
      fieldFilter,
      windowRange: null,
      pageInfo,
      degradedNote:
        part.detail !== requestedDetail ? `${requestedDetail}->${part.detail} (budget)` : null,
      tightMerge: part.tightMerge,
      expandAll,
      expandIds,
      studioConfig: options.studioConfig,
      includeFooter: false,
    });

    return {
      text: rendered.text,
      detail: part.detail,
      requestedDetail,
      degraded: part.detail !== requestedDetail ? `${requestedDetail}->${part.detail}` : null,
      lineCount: rendered.lineCount,
      charCount: rendered.charCount,
      page: clampedPage,
      totalPages,
      totalElements: allElements.length,
      shownElements: part.elements.length,
      elementIds: rendered.elementIds,
      mergedRuns: rendered.mergedRuns,
      window: {
        startSec: part.elements[0]?.startSec ?? 0,
        endSec: part.elements.length > 0 ? Math.max(...part.elements.map((e) => e.endSec)) : 0,
      },
      nextPage: clampedPage < totalPages ? clampedPage + 1 : null,
      prevPage: clampedPage > 1 ? clampedPage - 1 : null,
      revision: project.metadata?.revision ?? 0,
    };
  }

  // Otherwise run the deterministic budget degradation ladder (never silently truncates!)
  const tryRender = (effDetail, effTight, degradedNote) =>
    renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      sliceElements: candidateElements,
      totalElementsCount: allElements.length,
      totalDuration,
      detail: effDetail,
      focusLaneAlias,
      fieldFilter,
      windowRange,
      pageInfo: null,
      degradedNote,
      tightMerge: effTight,
      expandAll,
      expandIds,
      studioConfig: options.studioConfig,
      includeFooter: true,
    });

  const fitsBudget = (r) => r.lineCount <= maxLines && r.charCount <= maxChars;
  const budgetTag = `(budget ${maxLines} lines, ${maxChars} chars)`;

  // Step 0: Requested detail as-is
  let res = tryRender(requestedDetail, false, null);
  let effectiveDetail = requestedDetail;
  let degraded = null;

  if (!fitsBudget(res)) {
    // Step 1: full -> cut
    if (requestedDetail === 'full') {
      effectiveDetail = 'cut';
      degraded = `full->cut ${budgetTag}`;
      res = tryRender('cut', false, degraded);
    }
    // Step 2: -> overview
    if (!fitsBudget(res) && (requestedDetail === 'full' || requestedDetail === 'cut')) {
      effectiveDetail = 'overview';
      degraded = `${requestedDetail}->overview ${budgetTag}`;
      res = tryRender('overview', false, degraded);
    }
    // Step 3: -> overview+merge (tightened)
    if (!fitsBudget(res)) {
      effectiveDetail = 'overview';
      degraded = `${requestedDetail}->overview+merge ${budgetTag}`;
      res = tryRender('overview', true, degraded);
    }
    // Step 4: Auto-window Page 1 (guaranteed within budget!)
    if (!fitsBudget(res)) {
      const partitions = buildPaginationPartitions({
        allElements: candidateElements,
        project,
        laneMap,
        elemIndex,
        mediaById,
        activeCommentClipIds,
        totalDuration,
        detail: 'overview',
        focusLaneAlias: null,
        fieldFilter,
        tightMerge: true,
        expandAll,
        expandIds,
        studioConfig: options.studioConfig,
        maxLines,
        maxChars,
        degradedNote: `${requestedDetail}->overview+page1 ${budgetTag}`,
      });
      const totalPages = partitions.length;
      const part = partitions[0];
      const pageInfo = {
        page: 1,
        totalPages,
        nextCmd: totalPages > 1 ? `vs timeline --page 2 --detail overview` : null,
        prevCmd: null,
      };
      degraded = `${requestedDetail}->overview+page1 ${budgetTag}`;
      res = renderDocumentSlice({
        project,
        laneMap,
        elemIndex,
        mediaById,
        activeCommentClipIds,
        sliceElements: part.elements,
        totalElementsCount: allElements.length,
        totalDuration,
        detail: part.detail,
        focusLaneAlias: null,
        fieldFilter,
        windowRange: null,
        pageInfo,
        degradedNote: degraded,
        tightMerge: part.tightMerge,
        expandAll,
        expandIds,
        studioConfig: options.studioConfig,
        includeFooter: false,
      });
      return {
        text: res.text,
        detail: part.detail,
        requestedDetail,
        degraded,
        lineCount: res.lineCount,
        charCount: res.charCount,
        page: 1,
        totalPages,
        totalElements: allElements.length,
        shownElements: part.elements.length,
        elementIds: res.elementIds,
        mergedRuns: res.mergedRuns,
        window: {
          startSec: part.elements[0]?.startSec ?? 0,
          endSec: part.elements.length > 0 ? Math.max(...part.elements.map((e) => e.endSec)) : 0,
        },
        nextPage: totalPages > 1 ? 2 : null,
        prevPage: null,
        revision: project.metadata?.revision ?? 0,
      };
    }
  }

  return {
    text: res.text,
    detail: effectiveDetail,
    requestedDetail,
    degraded,
    lineCount: res.lineCount,
    charCount: res.charCount,
    page: 1,
    totalPages: 1,
    totalElements: allElements.length,
    shownElements: candidateElements.length,
    elementIds: res.elementIds,
    mergedRuns: res.mergedRuns,
    window: windowRange || { startSec: 0, endSec: totalDuration },
    nextPage: null,
    prevPage: null,
    revision: project.metadata?.revision ?? 0,
  };
}

export function showElement(project, elementId, options = {}) {
  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const fieldFilter = normalizeFieldFilters(options.fields);
  const totalDuration = getProjectTotalDuration(project);
  const allElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions: true });

  // Check clips/slots
  const clip = elemIndex.findClip(elementId);
  if (clip) {
    const item = allElements.find((e) => e.kind === 'clip' && e.clip.id === clip.id);
    const windowRange = { startSec: item.startSec, endSec: item.endSec };
    const rendered = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds: new Set(),
      sliceElements: [item],
      totalElementsCount: allElements.length,
      totalDuration,
      detail: 'full',
      fieldFilter,
      windowRange,
      includeFooter: false,
    });
    // Append any active comments specifically on this clip
    const extraLines = [];
    const clipComments = (project?.comments || []).filter(
      (c) => c.clipId === clip.id && c.status !== 'resolved',
    );
    for (const cmt of clipComments) {
      extraLines.push(
        `# ▲ ${cmt.id} ${formatTimecode(cmt.timeSec)} [${item.tfId}] ${cmt.status} ${JSON.stringify(cmt.text)}`,
      );
    }
    const text =
      extraLines.length > 0 ? `${rendered.text}${extraLines.join('\n')}\n` : rendered.text;
    return {
      text,
      elementId: item.tfId,
      clipId: clip.id,
      kind: clip.slot ? 'slot' : clip.overlay ? 'overlay' : clip.generation ? 'generation' : 'clip',
      window: windowRange,
      revision: project.metadata?.revision ?? 0,
    };
  }

  // Check caption cues
  if (elemIndex.cueById.has(elementId)) {
    const item = allElements.find((e) => e.kind === 'caption' && e.id === elementId);
    const windowRange = { startSec: item.startSec, endSec: item.endSec };
    const rendered = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds: new Set(),
      sliceElements: [item],
      totalElementsCount: allElements.length,
      totalDuration,
      detail: 'full',
      fieldFilter,
      windowRange,
      includeFooter: false,
    });
    return {
      text: rendered.text,
      elementId: item.tfId,
      kind: 'caption',
      window: windowRange,
      revision: project.metadata?.revision ?? 0,
    };
  }

  // Check FX regions
  const region = elemIndex.fxById.get(elementId);
  if (region) {
    const fps = project.metadata?.fps || 24;
    const aspect = project.metadata?.canvas?.aspectRatio || '16:9';
    const music = resolveMusicState(project);
    const lines = [
      '@tf 1',
      `@project ${project.metadata.slug} rev ${project.metadata.revision ?? 0}  fps ${fps}  aspect ${aspect}  music ${music.state}`,
      `# window ${formatTimecode(region.startSec)}..${formatTimecode(region.endSec)} of ${formatTimecode(totalDuration)}, 1 of ${allElements.length} elements  detail=full`,
      ...formatFxLine(region, project, laneMap, elemIndex, 'full', fieldFilter),
    ];
    return {
      text: `${lines.join('\n')}\n`,
      elementId: region.id,
      kind: 'fx',
      window: { startSec: region.startSec, endSec: region.endSec },
      revision: project.metadata?.revision ?? 0,
    };
  }

  throw new HttpError(
    404,
    `Element "${elementId}" not found in project.`,
    'unknown_id',
    { rule: 'unknown_id', elementId },
  );
}

export function printAffectedLaneRows(project, trackIds = []) {
  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const allElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions: false });
  const targetTrackIds = new Set(trackIds.filter(Boolean));
  const targetAliases = new Set();
  for (const tid of targetTrackIds) {
    const info = laneMap.resolveLane(tid);
    if (info) targetAliases.add(info.alias);
  }

  const outLines = [];
  for (const laneInfo of laneMap.lanes) {
    if (targetAliases.size > 0 && !targetAliases.has(laneInfo.alias)) continue;
    const laneItems = allElements.filter((e) => e.laneAlias === laneInfo.alias);
    let body = '';
    let prevEnd = 0;
    let prevItem = null;
    for (let i = 0; i < laneItems.length; i++) {
      const it = laneItems[i];
      if (i === 0) {
        if (it.startSec > 0.01) body += `-${formatGapNum(it.startSec)}-`;
      } else {
        const trans = prevItem ? formatTransitionToken(prevItem, it) : null;
        const gap = roundSec(it.startSec - prevEnd);
        if (trans) body += ` ${trans} `;
        else if (gap > 0.01) body += ` -${formatGapNum(gap)}- `;
      }
      body += formatElementBox(it, 'cut', { laneMap, mediaById });
      prevEnd = it.endSec;
      prevItem = it;
    }
    const label = `${laneInfo.alias} ${laneInfo.tfKind}`.padEnd(10);
    outLines.push(`${label}: |${body}|`);
  }
  return outLines.join('\n');
}

// ============================================================================
// Complete @tf 1 Parser (with Exact 1-Based Line & Column Diagnostics)
// ============================================================================
