// Diagnostic benchmark for tail-first chat open and switch latency across
// synthetic 1 MiB Claude and Codex JSONL transcripts. Run on demand:
//   pnpm exec tsx tests/perf/chat-tail-open.bench.ts

import { performance } from "node:perf_hooks";
import {
  createTranscriptState,
  keepShownRowIds,
  projectTranscript,
  reduceToolEvents,
  reduceTranscript,
  stabilizeTimelineItems,
  transcriptRows,
  type NormalizedChatMessage,
} from "../../packages/chat-core/src/index";
import { runtimeStoredRecords as claudeStoredRecords } from "../../plugins/provider-claude/src/runtimeStoredHistory";
import { runtimeStoredRecords as codexStoredRecords } from "../../plugins/provider-codex/src/runtimeStoredHistory";
import { createEnrichmentCache } from "../../src/components/Terminal/chatEnrichment";
import { enrichTimelineViewportFirst, priorityViewportRange } from "../../src/components/Terminal/chatViewportEnrichment";
import { chatWindowProjection } from "../../src/components/Terminal/chatWindow";
import { chatWindowRows } from "../../src/components/Terminal/chatWindowRowsModel";
import { CHAT_PAGE_SIZE } from "../../src/components/Terminal/chatPagingModel";
import { indexChatTranscript } from "../../src/components/Terminal/chatMountedTranscript";
import { mountedChatWindowFromGeometry } from "../../src/components/Terminal/chatMountedWindow";
import { projectBoundedChatWindow } from "../../src/components/Terminal/chatTailWindowModel";

const SESSION = "bench-session-1";

function buildClaudeJsonl(targetBytes: number): string[] {
  const lines: string[] = [];
  let bytes = 0;
  let turn = 0;
  const baseMs = Date.parse("2026-12-18T00:00:00.000Z");
  while (bytes < targetBytes) {
    turn += 1;
    const ts = baseMs + turn * 10_000;
    const batch = [
      {
        type: "user",
        uuid: `u-${turn}`,
        sessionId: SESSION,
        timestamp: new Date(ts).toISOString(),
        message: { role: "user", content: `Turn ${turn}: inspect the chat switch latency and fix tail paging.` },
      },
      {
        type: "assistant",
        uuid: `a1-${turn}`,
        sessionId: SESSION,
        timestamp: new Date(ts + 500).toISOString(),
        message: {
          id: `msg-a1-${turn}`,
          role: "assistant",
          content: [{ type: "tool_use", id: `tu-${turn}`, name: "Read", input: { file_path: `/repo/src/file_${turn % 20}.ts` } }],
        },
      },
      {
        type: "user",
        uuid: `tr-${turn}`,
        sessionId: SESSION,
        timestamp: new Date(ts + 1500).toISOString(),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `tu-${turn}`, content: `export const line_${turn} = "${"x".repeat(200)}";\n`.repeat(3) }],
        },
      },
      {
        type: "assistant",
        uuid: `a2-${turn}`,
        sessionId: SESSION,
        timestamp: new Date(ts + 3000).toISOString(),
        message: {
          id: `msg-a2-${turn}`,
          role: "assistant",
          content: [{ type: "text", text: `Checked file_${turn % 20}.ts on turn ${turn}. Summary with \`inlineCode\` and details.\n\n- Verified tail boundary\n- Checked paging` }],
        },
      },
    ];
    for (const entry of batch) {
      const line = `${JSON.stringify(entry)}\n`;
      lines.push(line);
      bytes += Buffer.byteLength(line);
    }
  }
  return lines;
}

function buildCodexJsonl(targetBytes: number): string[] {
  const lines: string[] = [];
  let bytes = 0;
  let turn = 0;
  const baseMs = Date.parse("2026-12-18T00:00:00.000Z");
  while (bytes < targetBytes) {
    turn += 1;
    const turnId = `turn-${turn}`;
    const ts = baseMs + turn * 10_000;
    const batch = [
      {
        type: "event_msg",
        timestamp: new Date(ts).toISOString(),
        payload: {
          type: "item_completed",
          thread_id: SESSION,
          turn_id: turnId,
          started_at_ms: ts,
          completed_at_ms: ts + 50,
          item: { id: `u-${turn}`, type: "userMessage", content: [{ type: "text", text: `Codex turn ${turn}: refactor window slicing for long transcript.` }] },
        },
      },
      {
        type: "event_msg",
        timestamp: new Date(ts + 500).toISOString(),
        payload: {
          type: "item_completed",
          thread_id: SESSION,
          turn_id: turnId,
          started_at_ms: ts + 500,
          completed_at_ms: ts + 1500,
          item: {
            id: `cmd-${turn}`,
            type: "commandExecution",
            command: `vitest run src/test_${turn % 10}.test.ts`,
            status: "completed",
            exit_code: 0,
            stdout: `PASS src/test_${turn % 10}.test.ts\n  ✓ case ${turn} (12 ms)\n`.repeat(5),
          },
        },
      },
      {
        type: "event_msg",
        timestamp: new Date(ts + 2500).toISOString(),
        payload: {
          type: "item_completed",
          thread_id: SESSION,
          turn_id: turnId,
          started_at_ms: ts + 2500,
          completed_at_ms: ts + 3500,
          item: {
            id: `a-${turn}`,
            type: "agentMessage",
            text: `Completed turn ${turn}. Verified window bounds and tail projection across **${turn}** turns.\n\n\`\`\`ts\nconst tail = rows.slice(-limit);\n\`\`\``,
          },
        },
      },
    ];
    for (const entry of batch) {
      const line = `${JSON.stringify(entry)}\n`;
      lines.push(line);
      bytes += Buffer.byteLength(line);
    }
  }
  return lines;
}

function measureCold(label: string, jsonlLines: string[], projectFn: (recs: unknown[]) => unknown[]) {
  const rawBytes = jsonlLines.reduce((acc, line) => acc + Buffer.byteLength(line), 0);
  const t0 = performance.now();
  let offset = 0;
  const parsedRecords = jsonlLines.map((line, row) => {
    const rec = { row, offset, value: JSON.parse(line) };
    offset += Buffer.byteLength(line);
    return rec;
  });
  const tParse = performance.now();
  const projectedRows = projectFn(parsedRecords);
  const tProject = performance.now();
  const wireJson = JSON.stringify({
    kind: "snapshot",
    offset_kind: "bytes",
    start_offset: 0,
    offset,
    pending: false,
    messages: projectedRows,
    source_session_id: SESSION,
    session_binding_nonce: "nonce-1",
    subscription_id: "sub-1",
  });
  const decoded = JSON.parse(wireJson) as { messages: NormalizedChatMessage[] };
  const tWire = performance.now();

  const { state } = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: SESSION, sessionBindingNonce: "nonce-1" },
    range: { start: 10_000_000, end: 10_000_000 + offset, unit: "bytes" },
    rows: decoded.messages,
  });
  transcriptRows(state, "timestamp");
  const proj = projectTranscript(state, [], "timestamp");
  const cache = createEnrichmentCache();
  const bounded = projectBoundedChatWindow({
    messages: proj.rows,
    windowSize: CHAT_PAGE_SIZE,
    followTail: true,
    anchorKey: null,
    startIdentity: null,
    endIdentity: null,
    projectSlice: (rawSlice) => {
      const reduced = stabilizeTimelineItems(undefined, keepShownRowIds(undefined, reduceToolEvents(rawSlice, "/repo", false)));
      const priority = priorityViewportRange(reduced, { includeTail: true, windowSize: CHAT_PAGE_SIZE });
      const enrichment = enrichTimelineViewportFirst(reduced, cache, { start: priority.start, end: priority.end });
      return { entries: chatWindowRows(enrichment.entries), leadingGap: null, reduced, deferredIndices: enrichment.deferredIndices };
    },
  });
  const items = bounded.projection.entries.map((entry) => entry.item);
  const winProj = chatWindowProjection(items, null, CHAT_PAGE_SIZE, null);
  const byId = new Map(bounded.projection.entries.map((entry) => [entry.msg.id, entry]));
  const enriched = winProj.items.map((item) => byId.get(item.kind === "message" ? item.message.id : item.event.message.id)!);
  const indexed = indexChatTranscript(enriched.map((entry) => entry.msg), new Map(), undefined);
  const mounted = mountedChatWindowFromGeometry({ geometry: indexed.geometry, scrollTop: 0, viewportHeight: 900, active: true, pinned: true });
  const tEnd = performance.now();

  console.log(
    `${label}: input=${(rawBytes / 1024).toFixed(1)}KiB rows=${projectedRows.length} wire=${(Buffer.byteLength(wireJson) / 1024).toFixed(1)}KiB `
    + `parse+proj=${(tProject - t0).toFixed(2)}ms wire=${(tWire - tProject).toFixed(2)}ms client=${(tEnd - tWire).toFixed(2)}ms `
    + `total=${(tEnd - t0).toFixed(2)}ms mounted=${mounted.end - mounted.start} (parse=${(tParse - t0).toFixed(2)}ms)`,
  );
  return { state, endOffset: 10_000_000 + offset };
}

function measureWarmDelta(
  label: string,
  baseState: ReturnType<typeof createTranscriptState>,
  baseOffset: number,
  deltaLines: string[],
  projectFn: (recs: unknown[]) => unknown[],
) {
  const t0 = performance.now();
  let offset = baseOffset;
  const parsedRecords = deltaLines.map((line, row) => {
    const rec = { row, offset, value: JSON.parse(line) };
    offset += Buffer.byteLength(line);
    return rec;
  });
  const projectedRows = projectFn(parsedRecords);
  const wireJson = JSON.stringify({
    kind: "delta",
    offset_kind: "bytes",
    start_offset: baseOffset,
    offset,
    pending: false,
    messages: projectedRows,
    source_session_id: SESSION,
    session_binding_nonce: "nonce-1",
    subscription_id: "sub-2",
  });
  const decoded = JSON.parse(wireJson) as { messages: NormalizedChatMessage[] };
  const { state } = reduceTranscript(baseState, {
    kind: "delta",
    authority: { sourceSessionId: SESSION, sessionBindingNonce: "nonce-1" },
    range: { start: baseOffset, end: offset, unit: "bytes" },
    rows: decoded.messages,
  });
  const proj = projectTranscript(state, [], "timestamp");
  const totalMs = performance.now() - t0;
  console.log(`${label}: lines=${deltaLines.length} rows=${projectedRows.length} wire=${(Buffer.byteLength(wireJson) / 1024).toFixed(2)}KiB total=${totalMs.toFixed(2)}ms rowsTotal=${proj.rows.length}`);
}

// Warm JIT
claudeStoredRecords(SESSION, buildClaudeJsonl(32 * 1024).map((line, row) => ({ row, offset: 0, value: JSON.parse(line) })) as never);
codexStoredRecords(SESSION, buildCodexJsonl(32 * 1024).map((line, row) => ({ row, offset: 0, value: JSON.parse(line) })) as never);

measureCold("BEFORE Claude (1024 KiB)", buildClaudeJsonl(1024 * 1024), (recs) => claudeStoredRecords(SESSION, recs as never));
const claudeAfter = measureCold("AFTER  Claude ( 128 KiB)", buildClaudeJsonl(128 * 1024), (recs) => claudeStoredRecords(SESSION, recs as never));
measureWarmDelta("AFTER  Claude warm delta (4 lines)", claudeAfter.state, claudeAfter.endOffset, buildClaudeJsonl(2 * 1024).slice(0, 4), (recs) => claudeStoredRecords(SESSION, recs as never));

measureCold("BEFORE Codex  (1024 KiB)", buildCodexJsonl(1024 * 1024), (recs) => codexStoredRecords(SESSION, recs as never));
const codexAfter = measureCold("AFTER  Codex  ( 128 KiB)", buildCodexJsonl(128 * 1024), (recs) => codexStoredRecords(SESSION, recs as never));
measureWarmDelta("AFTER  Codex  warm delta (3 lines)", codexAfter.state, codexAfter.endOffset, buildCodexJsonl(2 * 1024).slice(0, 3), (recs) => codexStoredRecords(SESSION, recs as never));
