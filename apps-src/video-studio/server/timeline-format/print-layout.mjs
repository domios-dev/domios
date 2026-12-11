import { EPS, roundSec, formatDur, formatGapNum, formatTimecode } from './common.mjs';
import { resolveMusicState, collectLightweightLint } from './model.mjs';
import { formatElementBox, formatTransitionToken, collectElementMetaLines, formatFxLine } from './print-elements.mjs';

export function computeDenseRunsForLane(laneItems, laneAlias, { activeCommentClipIds, tightMerge = false, expandAll = false, expandIds = new Set() }) {
  const minCount = tightMerge ? 3 : 4;
  const maxAvgDur = tightMerge ? 6.0 : 2.0;

  const isMergeEligible = (item) => {
    if (item.kind !== 'clip') return false;
    const c = item.clip;
    if (c.slot?.status === 'hold') return false;
    if (c.generation && c.generation.status !== 'done') return false;
    if (activeCommentClipIds.has(c.id)) return false;
    return true;
  };

  const segments = [];
  const runs = [];
  let runSeq = 0;
  let i = 0;
  while (i < laneItems.length) {
    if (!isMergeEligible(laneItems[i])) {
      segments.push({ type: 'item', item: laneItems[i] });
      i += 1;
      continue;
    }

    // Greedily extend contiguous run with gaps <= 0.1s
    let j = i + 1;
    while (j < laneItems.length && isMergeEligible(laneItems[j])) {
      const prev = laneItems[j - 1];
      const cur = laneItems[j];
      const gap = roundSec(cur.startSec - prev.endSec);
      if (gap > 0.1001) break;
      j += 1;
    }

    const slice = laneItems.slice(i, j);
    const totalDur = slice.reduce((acc, it) => acc + (it.endSec - it.startSec), 0);
    const avgDur = slice.length > 0 ? totalDur / slice.length : 0;

    if (slice.length >= minCount && avgDur <= maxAvgDur + 1e-4) {
      runSeq += 1;
      const runId = `run_${laneAlias}_${String(runSeq).padStart(2, '0')}`;
      const runMeta = {
        id: runId,
        laneAlias,
        count: slice.length,
        startSec: slice[0].startSec,
        endSec: slice[slice.length - 1].endSec,
        avgSec: roundSec(avgDur),
        items: slice,
        elementIds: slice.map((it) => it.tfId),
        clipIds: slice.map((it) => it.clip.id),
      };
      runs.push(runMeta);

      if (expandAll || expandIds.has(runId)) {
        for (const it of slice) {
          segments.push({ type: 'item', item: it });
        }
      } else {
        segments.push({ type: 'merged_run', run: runMeta });
      }
      i = j;
    } else {
      for (const it of slice) {
        segments.push({ type: 'item', item: it });
      }
      i = j;
    }
  }

  return { segments, runs };
}

// ============================================================================
// Core Printer & Budget / Pagination Engine
// ============================================================================

export function collectAllElements(project, laneMap, elemIndex, { includeCaptions = true } = {}) {
  const elements = [];
  for (const clip of project?.timeline?.clips || []) {
    const laneInfo = laneMap.resolveLane(clip.trackId);
    const track = laneInfo?.track || { id: clip.trackId, kind: 'video', order: 0 };
    const laneAlias = laneInfo?.alias || clip.trackId;
    const laneOrder = laneInfo?.order ?? 0;
    elements.push({
      kind: 'clip',
      id: clip.id,
      tfId: elemIndex.getTfId(clip),
      trackId: clip.trackId,
      laneAlias,
      laneOrder,
      track,
      clip,
      startSec: roundSec(clip.startSec),
      endSec: roundSec(clip.startSec + clip.durationSec),
      durationSec: roundSec(clip.durationSec),
    });
  }

  if (includeCaptions && laneMap.activeCapTrack) {
    const capLane = laneMap.lanes.find((l) => l.tfKind === 'captions');
    const laneAlias = capLane?.alias || 'C1';
    const laneOrder = capLane?.order ?? laneMap.lanes.length;
    const trackId = capLane?.trackId || laneMap.activeCapTrack.id;
    for (const cue of laneMap.activeCapTrack.cues || []) {
      elements.push({
        kind: 'caption',
        id: cue.id,
        tfId: cue.id,
        trackId,
        laneAlias,
        laneOrder,
        track: capLane?.track || null,
        cue,
        startSec: roundSec(cue.startSec),
        endSec: roundSec(cue.endSec),
        durationSec: roundSec(cue.endSec - cue.startSec),
      });
    }
  }

  // Canonical deterministic ordering per Section 5.2: (startSec, laneOrder, id)
  elements.sort((a, b) => {
    if (Math.abs(a.startSec - b.startSec) > 1e-6) return a.startSec - b.startSec;
    if (a.laneOrder !== b.laneOrder) return a.laneOrder - b.laneOrder;
    return String(a.tfId).localeCompare(String(b.tfId));
  });

  return elements;
}

export function renderDocumentSlice({
  project,
  laneMap,
  elemIndex,
  mediaById,
  activeCommentClipIds,
  sliceElements,
  totalElementsCount,
  totalDuration,
  detail,
  focusLaneAlias = null,
  fieldFilter = null,
  windowRange = null,
  pageInfo = null,
  degradedNote = null,
  tightMerge = false,
  expandAll = false,
  expandIds = new Set(),
  studioConfig = null,
  includeFooter = true,
}) {
  const lines = [];
  const fps = project.metadata?.fps || 24;
  const aspect = project.metadata?.canvas?.aspectRatio || '16:9';
  const rev = project.metadata?.revision ?? 0;
  const music = resolveMusicState(project);

  lines.push('@tf 1');

  const projectParts = [
    `@project ${project.metadata.slug}`,
    `rev ${rev}`,
    ` fps ${fps}`,
    ` aspect ${aspect}`,
    ` music ${music.state}`,
  ];
  if (music.dropBar !== null && detail !== 'overview') {
    projectParts.push(`drop=bar${music.dropBar}`);
  }
  if (detail !== 'overview' && totalDuration > 0) {
    projectParts.push(`duration ${formatDur(totalDuration)}`);
  }
  lines.push(projectParts.join(' '));

  // Build # window / focus / degradation header line if needed
  const headerTags = [];
  if (windowRange || pageInfo || focusLaneAlias || degradedNote) {
    const winStart = windowRange
      ? windowRange.startSec
      : sliceElements.length > 0
        ? Math.min(...sliceElements.map((e) => e.startSec))
        : 0;
    const winEnd = windowRange
      ? windowRange.endSec
      : sliceElements.length > 0
        ? Math.max(...sliceElements.map((e) => e.endSec))
        : totalDuration;
    headerTags.push(
      `window ${formatTimecode(winStart)}..${formatTimecode(winEnd)} of ${formatTimecode(totalDuration)}, ${sliceElements.length} of ${totalElementsCount} elements`,
    );
    if (pageInfo) {
      headerTags.push(`page=${pageInfo.page}/${pageInfo.totalPages}`);
    }
    if (focusLaneAlias) {
      headerTags.push(`focus=${focusLaneAlias}(full)`);
      headerTags.push('others=overview');
    } else {
      headerTags.push(`detail=${detail}`);
    }
    if (degradedNote) {
      headerTags.push(`degraded=${degradedNote}`);
    }
    if (pageInfo?.nextCmd) {
      headerTags.push(`next="${pageInfo.nextCmd}"`);
    }
    if (pageInfo?.prevCmd) {
      headerTags.push(`prev="${pageInfo.prevCmd}"`);
    }
    lines.push(`# ${headerTags.join('  ')}`);
  }

  // Group sliceElements by laneAlias
  const itemsByLane = new Map();
  for (const el of sliceElements) {
    const arr = itemsByLane.get(el.laneAlias) || [];
    arr.push(el);
    itemsByLane.set(el.laneAlias, arr);
  }

  const allMergedRuns = [];
  const laneWindowBase = windowRange ? windowRange.startSec : 0;

  // Determine lane order (visual upper-to-lower, then overlay, captions, audio — matching track.order)
  for (const laneInfo of laneMap.lanes) {
    const laneItems = (itemsByLane.get(laneInfo.alias) || []).sort((a, b) => {
      if (Math.abs(a.startSec - b.startSec) > 1e-6) return a.startSec - b.startSec;
      return String(a.tfId).localeCompare(String(b.tfId));
    });

    // Determine effective detail for this lane
    const isFocusedLane =
      focusLaneAlias !== null &&
      (laneInfo.alias === focusLaneAlias || laneInfo.alias.startsWith(`${focusLaneAlias}.`));
    const laneDetail = focusLaneAlias ? (isFocusedLane ? 'full' : 'overview') : detail;

    // Skip empty lanes when windowed or caption lane in overview (unless focused)
    if (laneItems.length === 0) {
      if (laneInfo.tfKind === 'captions' && laneDetail === 'overview' && !isFocusedLane) continue;
      if (windowRange || pageInfo) continue;
      if (laneInfo.tfKind === 'captions') continue;
    }

    // Apply dense-run merge in overview mode
    let segments;
    if (laneDetail === 'overview') {
      const merged = computeDenseRunsForLane(laneItems, laneInfo.alias, {
        activeCommentClipIds,
        tightMerge,
        expandAll,
        expandIds,
      });
      segments = merged.segments;
      allMergedRuns.push(...merged.runs);
    } else {
      segments = laneItems.map((item) => ({ type: 'item', item }));
    }

    // Render lane body
    let body = '';
    let prevEnd = laneWindowBase;
    let prevItem = null;

    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      const segStart = seg.type === 'item' ? seg.item.startSec : seg.run.startSec;
      const segEnd = seg.type === 'item' ? seg.item.endSec : seg.run.endSec;

      if (idx === 0) {
        const leadingGap = roundSec(segStart - laneWindowBase);
        if (leadingGap > 0.01) {
          body += `-${formatGapNum(leadingGap)}-`;
        }
        const explicitAnchor =
          leadingGap < -0.01 && laneDetail !== 'overview' ? segStart : null;
        if (seg.type === 'item') {
          body += formatElementBox(seg.item, laneDetail, {
            laneMap,
            mediaById,
            explicitAnchorSec: explicitAnchor,
          });
        } else {
          const r = seg.run;
          body += `[${r.count} clips ${formatTimecode(r.startSec)}..${formatTimecode(r.endSec)} avg ${r.avgSec.toFixed(1)}s id=${r.id}]`;
        }
      } else {
        const gap = roundSec(segStart - prevEnd);
        const transToken =
          laneDetail !== 'overview' && seg.type === 'item' && prevItem
            ? formatTransitionToken(prevItem, seg.item)
            : null;
        if (transToken) {
          body += ` ${transToken} `;
        } else if (gap > 0.01) {
          body += ` -${formatGapNum(gap)}- `;
        }
        // Adjacent (gap <= 0.01): emit direct `][` with zero gap
        const explicitAnchor =
          gap < -0.01 && laneDetail !== 'overview' ? segStart : null;
        if (seg.type === 'item') {
          body += formatElementBox(seg.item, laneDetail, {
            laneMap,
            mediaById,
            explicitAnchorSec: explicitAnchor,
          });
        } else {
          const r = seg.run;
          body += `[${r.count} clips ${formatTimecode(r.startSec)}..${formatTimecode(r.endSec)} avg ${r.avgSec.toFixed(1)}s id=${r.id}]`;
        }
      }

      prevEnd = segEnd;
      prevItem = seg.type === 'item' ? seg.item : null;
    }

    // Lane flags
    const flags = [];
    if (laneInfo.track?.muted) flags.push('muted');
    if (laneInfo.track?.visible === false) flags.push('hidden');
    if (laneInfo.track?.locked) flags.push('locked');
    const hasCurves = laneItems.some(
      (it) =>
        it.kind === 'clip' &&
        ((it.clip.keyframes || []).length > 0 || (it.clip.compositingKeyframes || []).length > 0),
    );
    if (hasCurves && (laneDetail === 'cut' || laneDetail === 'full')) flags.push('curves');
    const flagSuffix = flags.length > 0 ? ` [${flags.join(',')}]` : '';

    const laneLabel = `${laneInfo.alias} ${laneInfo.tfKind}`.padEnd(10);
    lines.push(`${laneLabel}: |${body}|${flagSuffix}`);

    // Indented meta blocks for full detail
    if (laneDetail === 'full') {
      for (const seg of segments) {
        if (seg.type !== 'item') continue;
        const metaLines = collectElementMetaLines(seg.item, project, {
          laneMap,
          mediaById,
          fieldFilter,
        });
        if (metaLines.length > 0) {
          lines.push(`  ${seg.item.tfId}:`);
          lines.push(...metaLines);
        }
      }
    }
  }

  // FX regions overlapping current slice/window
  const sliceClipIds = new Set(
    sliceElements.filter((e) => e.kind === 'clip').map((e) => e.clip.id),
  );
  const fxRegions = (project?.timeline?.effectRegions || []).filter((r) => {
    if (windowRange) {
      return r.endSec >= windowRange.startSec - EPS && r.startSec <= windowRange.endSec + EPS;
    }
    if (pageInfo) {
      return sliceClipIds.has(r.upperClipId) || sliceClipIds.has(r.lowerClipId);
    }
    return true;
  });
  for (const r of fxRegions) {
    lines.push(...formatFxLine(r, project, laneMap, elemIndex, detail, fieldFilter));
  }

  // Destinations (only if --fields destinations or full with destinations configured)
  const wantDestinations = fieldFilter && fieldFilter.has('@dest');
  if (wantDestinations && Array.isArray(studioConfig?.destinations)) {
    for (const d of studioConfig.destinations) {
      const framing = d.framing ? ` framing=${d.framing}` : '';
      lines.push(
        `@dest ${d.id} ${d.aspect || '16:9'} ${d.width || 1920}x${d.height || 1080} ${d.fps || 30}fps ${d.lufs ?? -14}LUFS${framing}`,
      );
    }
  }

  // Concise read-only footer (# comments, markers, lint)
  if (includeFooter) {
    const openComments = (project?.comments || []).filter((c) => c.status !== 'resolved');
    if (openComments.length > 0) {
      if (detail === 'overview') {
        lines.push(`# comments: ${openComments.length} open`);
      } else {
        for (const cmt of openComments.slice(0, 5)) {
          const clipRef = cmt.clipId ? ` [${cmt.clipId}]` : '';
          const timeRange =
            cmt.endSec !== undefined
              ? `${formatTimecode(cmt.timeSec)}..${formatTimecode(cmt.endSec)}`
              : formatTimecode(cmt.timeSec);
          const rectPart =
            detail === 'full' && cmt.bbox
              ? ` rect=(${cmt.bbox.x},${cmt.bbox.y},${cmt.bbox.w},${cmt.bbox.h})`
              : '';
          lines.push(
            `# ▲ ${cmt.id} ${timeRange}${clipRef}${rectPart} ${cmt.status} ${JSON.stringify(cmt.text)}`,
          );
        }
        if (openComments.length > 5) {
          lines.push(`# comments: +${openComments.length - 5} more open`);
        }
      }
    }

    if (detail !== 'overview' && (project?.markers?.length || music.dropBar !== null)) {
      const mParts = [];
      if (music.dropBar !== null) {
        mParts.push(`drop=bar${music.dropBar}(f${project.musicLock.dropFrame})`);
      }
      for (const mk of (project.markers || []).slice(0, 4)) {
        mParts.push(`${mk.label}=${formatTimecode(mk.timeSec)}`);
      }
      if (mParts.length > 0) {
        lines.push(`# markers: ${mParts.join(' ')}`);
      }
    }

    const lintIssues = collectLightweightLint(project, laneMap, elemIndex);
    if (lintIssues.length > 0 && !pageInfo) {
      lines.push(`# lint: ${lintIssues.slice(0, 3).join('; ')}`);
    }
  }

  const text = `${lines.join('\n')}\n`;
  return {
    text,
    lineCount: lines.length,
    charCount: text.length,
    mergedRuns: allMergedRuns,
    elementIds: sliceElements.map((e) => e.tfId),
  };
}

export function buildPaginationPartitions({
  allElements,
  project,
  laneMap,
  elemIndex,
  mediaById,
  activeCommentClipIds,
  totalDuration,
  detail,
  focusLaneAlias,
  fieldFilter,
  tightMerge,
  expandAll,
  expandIds,
  studioConfig,
  maxLines,
  maxChars,
  degradedNote,
}) {
  if (allElements.length === 0) {
    return [{ startIdx: 0, endIdx: 0, elements: [], detail, tightMerge }];
  }

  const fits = (slice, effDetail, effTight) => {
    const probe = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      sliceElements: slice,
      totalElementsCount: allElements.length,
      totalDuration,
      detail: effDetail,
      focusLaneAlias,
      fieldFilter,
      pageInfo: {
        page: 99,
        totalPages: 99,
        nextCmd: 'vs timeline --page 100 --detail overview',
        prevCmd: 'vs timeline --page 98 --detail overview',
      },
      degradedNote,
      tightMerge: effTight,
      expandAll,
      expandIds,
      studioConfig,
      includeFooter: false,
    });
    return probe.lineCount <= maxLines && probe.charCount <= maxChars;
  };

  const partitions = [];
  let cursor = 0;

  while (cursor < allElements.length) {
    const remaining = allElements.length - cursor;
    let effDetail = detail;
    let effTight = tightMerge;

    // Ensure at least 1 element fits (degrade single-page detail if needed)
    if (!fits(allElements.slice(cursor, cursor + 1), effDetail, effTight)) {
      if (effDetail === 'full') effDetail = 'cut';
      if (!fits(allElements.slice(cursor, cursor + 1), effDetail, effTight)) {
        effDetail = 'overview';
        effTight = true;
      }
    }

    // Binary search for max count in [1..remaining] that fits strictly within budget
    let lo = 1;
    let hi = remaining;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const cand = allElements.slice(cursor, cursor + mid);
      if (fits(cand, effDetail, effTight)) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    partitions.push({
      startIdx: cursor,
      endIdx: cursor + best,
      elements: allElements.slice(cursor, cursor + best),
      detail: effDetail,
      tightMerge: effTight,
    });
    cursor += best;
  }

  return partitions;
}
