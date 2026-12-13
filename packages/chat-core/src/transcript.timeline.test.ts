import { expect, test } from "vitest";
import { parseDsBlocks } from "./dsBlocks";
import { envelopeRows, type MessageSegment } from "./envelope";
import { reconcileRow } from "./merge";
import {
  createTranscriptState,
  projectTranscript,
  reduceTranscript,
  transcriptBackfillCursor,
  transcriptCommittedEnd,
  transcriptOffsetKind,
  transcriptRows,
} from "./transcript";
import { reduceToolEvents } from "./toolEvents";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "thread", sessionBindingNonce: "binding" };
const at = (second: number) => new Date(Date.UTC(2026, 10, 28, 6, 54, second)).toISOString();
const routed = "<domios from=\"tab\" label=\"Forge\" tab=\"sender\">refinement complete</domios>";
const report: NormalizedChatMessage = {
  id: "forge-report", type: "user", content: routed, timestamp: at(13), seq: 4767,
};
const command = (id: string, seq: number, second: number): NormalizedChatMessage => ({
  id, type: "tool_call", content: id, toolId: id, toolKind: "command", seq, timestamp: at(second),
  toolInput: { command: id, commandBatchId: "work" },
});

function timeline(rows: NormalizedChatMessage[]) {
  return reduceToolEvents(rows).map(item => item.kind === "message"
    ? { id: item.message.id, members: [] }
    : { id: item.event.message.id, members: (item.event.commandBatch ?? []).map(member => member.message.id) });
}

test("routed input stays between the same tool rows across live patches, backfill and reload", () => {
  const before = command("before", 4766, 8);
  const after = command("after", 4768, 31);
  const initial = [before, report, after];
  const range = { start: 100, end: 200 };
  const snapshot = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range, rows: initial }).state;
  const expected = initial.map(row => ({ id: row.id, members: [] }));
  expect(timeline(projectTranscript(snapshot, [], "source").rows)).toEqual(expected);

  const updatedReport = { ...report, timestamp: at(-18) };
  const result: NormalizedChatMessage = {
    id: "after-result", type: "tool_result", content: "done", toolId: after.id, seq: 4771, timestamp: at(12),
  };
  const live = reduceTranscript(snapshot, {
    kind: "delta", authority, range: null, rows: [result, updatedReport],
  }).state;
  expect(timeline(projectTranscript(live, [], "source").rows)).toEqual(expected);
  expect(transcriptRows(live, "source").find(row => row.id === report.id)?.timestamp).toBe(updatedReport.timestamp);
  const tool = reduceToolEvents(projectTranscript(live, [], "source").rows).at(-1);
  expect(tool?.kind === "tool" && tool.event.result).toBe("done");

  const older: NormalizedChatMessage = { id: "older", type: "assistant", seq: 4765, content: "older" };
  const paged = reduceTranscript(live, {
    kind: "backfill", authority, range: { start: 0, end: range.start }, rows: [older],
  }).state;
  const reloaded = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: range.end }, rows: [older, before, updatedReport, after, result],
  }).state;
  const whole = [{ id: older.id, members: [] }, ...expected];
  expect(timeline(projectTranscript(paged, [], "source").rows)).toEqual(whole);
  expect(timeline(projectTranscript(reloaded, [], "source").rows)).toEqual(whole);
});

test("source ordering keeps the exact provider echo and one held send", () => {
  const before = command("before", 4766, 8);
  const after = command("after", 4768, 31);
  const state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null,
    rows: [before, { ...report, timestamp: at(-18), correlationId: "forge" }, after],
  }).state;
  const projection = projectTranscript(state, [
    { id: "pending-forge", correlationId: "forge", content: routed, sentAtMs: Date.parse(at(13)) },
    { id: "held", content: "next", sentAtMs: Date.parse(at(30)), held: true, neverWritten: true },
  ], "source");
  expect(projection.rows.map(row => row.id)).toEqual([before.id, report.id, after.id, "held"]);
  expect(projection.echoes.has("pending-forge")).toBe(true);
  expect(projection.pending.map(send => send.id)).toEqual(["held"]);
});

const richBody = 'refinement complete\n\n<ds-page src="C:/fixture/index.html" />';
const richTip = "reply to Forge";
const richWire = `<domios from="tab" label="Forge" tab="sender">${richBody} <tip>${richTip}</tip></domios>`;
const frame: MessageSegment = {
  type: "frame", kind: "tab", from: "tab", attrs: { from: "tab", label: "Forge", tab: "sender" },
  body: richBody, tip: richTip,
};
const richReport = { ...report, content: richBody, inboundKind: "tab" as const, segments: [frame] };
const rawEcho: NormalizedChatMessage = {
  ...report, content: `<pasted_content>\n${richWire.replaceAll("\n", "\r\n")}\n</pasted_content>`,
};

test("partial input stays plain until complete, and stale live and stored copies keep the completed card", () => {
  const prefix = richWire.slice(0, richWire.indexOf("<ds-page") + 8);
  const partial = { ...report, content: prefix, segments: [{ type: "text" as const, text: prefix }] };
  const range = { start: 0, end: 100 };
  const advance = (state: ReturnType<typeof createTranscriptState>, row: NormalizedChatMessage, kind: "snapshot" | "delta") =>
    reduceTranscript(state, { kind, authority, range: kind === "snapshot" ? range : null, rows: [row] }).state;
  let state = advance(createTranscriptState(), partial, "snapshot");
  for (const row of [partial, { ...partial }]) {
    state = advance(state, row, "delta");
    expect(projectTranscript(state, [], "source").rows[0].segments?.[0]?.type).toBe("text");
  }
  for (const [row, kind] of [
    [richReport, "snapshot"], [rawEcho, "delta"], [richReport, "delta"],
    [rawEcho, "snapshot"], [partial, "delta"], [richReport, "snapshot"],
  ] as const) {
    state = advance(state, row, kind);
    const projected = projectTranscript(state, [], "source").rows;
    expect(projected.map(item => item.id)).toEqual([report.id]);
    expect(projected[0].segments).toEqual([frame]);
    const [card] = envelopeRows(projected[0].segments!);
    expect(card.frame?.tip).toBe(richTip);
    expect(parseDsBlocks(card.content).map(part => part.type)).toEqual(["markdown", "block"]);
  }
  const edited = richWire.replace("refinement complete", "quoted body");
  state = advance(state, { ...report, content: edited }, "delta");
  expect(projectTranscript(state, [], "source").rows[0].segments).toBe(undefined);
});

test("a reused ID cannot carry a routed card into a new session or a different send", () => {
  const state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null, rows: [{ ...richReport, correlationId: "original" }],
  }).state;
  const replaced = reduceTranscript(state, {
    kind: "delta", authority, range: null, rows: [{ ...rawEcho, correlationId: "other" }],
  }).state;
  const rotated = reduceTranscript(state, {
    kind: "snapshot", authority: { ...authority, sourceSessionId: "other" }, range: null, rows: [rawEcho],
  }).state;
  for (const next of [replaced, rotated]) {
    expect(projectTranscript(next, [], "source").rows[0].segments).toBe(undefined);
  }
});

test("a ranged echo retains the card when the earlier range is evicted", () => {
  const state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 100 }, rows: [richReport],
  }).state;
  const next = reduceTranscript(state, {
    kind: "delta", authority, range: { start: 100, end: 200 }, rows: [rawEcho],
  }, 1).state;
  expect(next.evictedOlder).toBe(1);
  const [row] = projectTranscript(next, [], "source").rows;
  expect(row.segments).toEqual([frame]);
});

test("a cold wrapped echo with exact host correlation projects the completed card", () => {
  const state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null, rows: [{ ...rawEcho, correlationId: "trusted" }],
  }).state;
  const result = projectTranscript(state, [
    { id: report.id, correlationId: "trusted", content: richWire, sentAtMs: Date.parse(at(13)),
      flowAtMs: Date.parse(at(13)), segments: [frame] },
  ], "source");
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0].segments).toEqual([{ ...frame, correlationId: "trusted" }]);
});

test("terminal command and video tools resist late running updates while active controls and changed nonces stay accurate", () => {
  const cmdDone: NormalizedChatMessage = {
    id: "cmd-1", type: "tool_call", content: "", toolId: "cmd-1", toolKind: "command",
    toolName: "commandExecution", toolInput: { command: "echo ok" },
    toolStatus: "completed", toolExitCode: 0, toolError: false, toolResult: "ok",
    toolStartedAtMs: 1_000, toolCompletedAtMs: 2_000, seq: 10, timestamp: at(10),
  };
  const videoFailed: NormalizedChatMessage = {
    id: "vid-1", type: "tool_call", content: "", toolId: "vid-1", toolKind: "generic",
    toolName: "video · render", toolInput: { shot: "s1" },
    toolStatus: "failed", toolError: true, toolResult: "codec error",
    toolStartedAtMs: 1_500, toolCompletedAtMs: 2_500, seq: 11, timestamp: at(11),
  };
  const activeControl: NormalizedChatMessage = {
    id: "cmd-active", type: "tool_call", content: "", toolId: "cmd-active", toolKind: "command",
    toolName: "commandExecution", toolInput: { command: "sleep 30" },
    toolStatus: "running", toolStartedAtMs: 3_000, toolResult: "still running", seq: 12, timestamp: at(12),
  };

  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 120, unit: "bytes" },
    rows: [cmdDone, videoFailed, activeControl],
  }).state;

  // Late running updates for settled IDs never downgrade them; active control keeps running and grows output.
  state = reduceTranscript(state, {
    kind: "delta", authority, range: null,
    rows: [
      { ...cmdDone, toolStatus: "running", toolExitCode: undefined, toolError: undefined, toolCompletedAtMs: undefined, toolResult: "partial", seq: 13 },
      { ...videoFailed, toolStatus: "running", toolError: undefined, toolCompletedAtMs: undefined, toolResult: "rendering", seq: 14 },
      { ...activeControl, toolResult: "still running\nline 2", seq: 15 },
    ],
  }).state;

  const events = reduceToolEvents(projectTranscript(state, [], "source").rows);
  expect(events).toHaveLength(3);
  expect(events.map(item => item.kind === "tool" ? [item.event.id, item.event.status] : [])).toEqual([
    ["cmd-1", "success"],
    ["vid-1", "error"],
    ["cmd-active", "pending"],
  ]);
  const activeEvent = events[2].kind === "tool" ? events[2].event : null;
  expect(activeEvent?.result).toBe("still running\nline 2");
  expect(activeEvent?.message.toolStatus).toBe("running");

  // Changed sessionBindingNonce rotates state cleanly and does not carry over prior terminal state.
  const rotated = reduceTranscript(state, {
    kind: "snapshot",
    authority: { ...authority, sessionBindingNonce: "binding-2" },
    range: { start: 0, end: 80, unit: "bytes" },
    rows: [{ ...cmdDone, toolStatus: "running", toolExitCode: undefined, toolError: undefined, toolCompletedAtMs: undefined }],
  });
  expect(rotated.outcome).toBe("rotated");
  const rotatedEvents = reduceToolEvents(projectTranscript(rotated.state, [], "source").rows);
  expect(rotatedEvents[0]?.kind === "tool" && rotatedEvents[0].event.status).toBe("pending");
});

test("ranged gap catch-up supersedes stale unranged running tools and partial assistant text once without regression", () => {
  const askUser: NormalizedChatMessage = { id: "ask-turn", type: "user", content: "Proceed?", seq: 1, timestamp: at(1) };
  const cmdRunning: NormalizedChatMessage = {
    id: "cmd-gap", type: "tool_call", content: "", toolId: "cmd-gap", toolKind: "command",
    toolName: "commandExecution", toolInput: { command: "Get-Content rim37a.log" },
    toolStatus: "running", toolStartedAtMs: 10_000, toolResult: "partial log", seq: 2, timestamp: at(2),
  };
  const videoRunning: NormalizedChatMessage = {
    id: "vid-gap", type: "tool_call", content: "", toolId: "vid-gap", toolKind: "generic",
    toolName: "video · probe", toolInput: { path: "shot.mp4" },
    toolStatus: "running", toolStartedAtMs: 11_000, seq: 3, timestamp: at(3),
  };
  const partialReply: NormalizedChatMessage = {
    id: "reply-ver", type: "assistant", content: "**Версия", seq: 4, timestamp: at(4),
  };

  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 100, unit: "bytes" }, rows: [askUser],
  }).state;
  // Unranged live deltas arrive before disconnect.
  state = reduceTranscript(state, {
    kind: "delta", authority, range: null, rows: [cmdRunning, videoRunning, partialReply],
  }).state;

  // Gap catch-up ranged snapshot returns authoritative terminal tool statuses and full later text.
  const completeReply: NormalizedChatMessage = {
    ...partialReply, content: "**Версия 1.24.3** — complete authoritative answer.", seq: 4,
  };
  const laterReply: NormalizedChatMessage = {
    id: "reply-later", type: "assistant", content: "Follow-up summary", seq: 5, timestamp: at(30),
  };
  const catchUpBatch = {
    kind: "snapshot" as const,
    authority,
    range: { start: 0, end: 240, unit: "bytes" as const },
    rows: [
      askUser,
      { ...cmdRunning, toolStatus: "completed" as const, toolExitCode: 0, toolError: false, toolResult: "full log", toolCompletedAtMs: 12_000 },
      { ...videoRunning, toolStatus: "completed" as const, toolError: false, toolResult: "ok", toolCompletedAtMs: 13_000 },
      completeReply,
      laterReply,
    ],
  };

  // Refresh twice and replay a late stale partial delta.
  state = reduceTranscript(state, catchUpBatch).state;
  state = reduceTranscript(state, catchUpBatch).state;
  state = reduceTranscript(state, { kind: "delta", authority, range: null, rows: [partialReply, cmdRunning] }).state;

  const rows = projectTranscript(state, [], "source").rows;
  expect(rows.map(row => row.id)).toEqual(["ask-turn", "cmd-gap", "vid-gap", "reply-ver", "reply-later"]);
  expect(rows.find(row => row.id === "reply-ver")?.content).toBe(completeReply.content);
  const reduced = reduceToolEvents(rows);
  expect(reduced[1]?.kind === "tool" && reduced[1].event.status).toBe("success");
  expect(reduced[2]?.kind === "tool" && reduced[2].event.status).toBe("success");

  // Switching from an items fallback snapshot to a bytes snapshot adopts cleanly without unit collision.
  const itemsState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 200, unit: "items" }, rows: [askUser, cmdRunning],
  }).state;
  const upgraded = reduceTranscript(itemsState, {
    kind: "snapshot", authority, range: { start: 0, end: 150, unit: "bytes" }, rows: catchUpBatch.rows,
  });
  expect(upgraded.outcome).toBe("adopted");
  expect(projectTranscript(upgraded.state, [], "source").rows.find(row => row.id === "cmd-gap")?.toolStatus).toBe("completed");
});

test("tool_result settles a running tool_call and command batches isolate unrelated utility jobs", () => {
  const callRunning: NormalizedChatMessage = {
    id: "async-call", type: "tool_call", content: "", toolId: "async-call", toolKind: "command",
    toolName: "exec_command", toolInput: { command: "Get-Content rim37a.log" },
    toolStatus: "running", toolStartedAtMs: 5_000, toolResult: "chunk 1",
  };
  const settledResult: NormalizedChatMessage = {
    id: "async-call:result", type: "tool_result", content: "chunk 2", toolId: "async-call",
    toolExitCode: 0, toolCompletedAtMs: 9_000,
  };
  const stillRunningOnly = reduceToolEvents([callRunning]);
  expect(stillRunningOnly[0]?.kind === "tool" && stillRunningOnly[0].event.status).toBe("pending");
  const settled = reduceToolEvents([callRunning, settledResult]);
  expect(settled).toHaveLength(1);
  expect(settled[0]?.kind === "tool" && settled[0].event.status).toBe("success");
  expect(settled[0]?.kind === "tool" && settled[0].event.message.toolStatus).toBe("completed");

  const closeDone: NormalizedChatMessage = {
    id: "close-52438", type: "tool_call", content: "", toolId: "close-52438", toolKind: "command",
    toolFlowId: "turn-m", sourceSessionId: "s-mobile",
    toolInput: { command: "Close-Session 52438", commandBatchId: "mix" },
    toolStatus: "completed", toolError: false, toolExitCode: 0, toolStartedAtMs: 1_000, toolCompletedAtMs: 1_500, toolResult: "closed",
  };
  const failRead: NormalizedChatMessage = {
    id: "read-fail", type: "tool_call", content: "", toolId: "read-fail", toolKind: "command",
    toolFlowId: "turn-m", sourceSessionId: "s-mobile",
    toolInput: { command: "Get-Content missing.json", commandBatchId: "mix" },
    toolStatus: "failed", toolError: true, toolExitCode: 2, toolStartedAtMs: 2_000, toolCompletedAtMs: 2_300, toolResult: "not found",
  };
  const liveRead: NormalizedChatMessage = {
    id: "read-live", type: "tool_call", content: "", toolId: "read-live", toolKind: "command",
    toolFlowId: "turn-m", sourceSessionId: "s-mobile",
    toolInput: { command: "Get-Content look37.py", commandBatchId: "mix" },
    toolStatus: "running", toolStartedAtMs: 4_000, toolResult: "partial yield",
  };
  const utilityJob: NormalizedChatMessage = {
    id: "util-job", type: "tool_call", content: "", toolId: "util-job", toolKind: "command",
    toolFlowId: "turn-m", sourceSessionId: "s-mobile",
    toolInput: { command: "build.sh dev", commandBatchId: "mix" },
    toolBackgroundTaskId: "utility-99", toolStatus: "running", toolStartedAtMs: 500,
  };

  const midRun = reduceToolEvents([closeDone, failRead, liveRead, utilityJob]);
  expect(midRun).toHaveLength(2);
  const groupBefore = midRun[0]?.kind === "tool" ? midRun[0].event : null;
  const utilityBefore = midRun[1]?.kind === "tool" ? midRun[1].event : null;
  expect(groupBefore?.commandBatch?.map(m => [m.id, m.status])).toEqual([
    ["close-52438", "success"],
    ["read-fail", "error"],
    ["read-live", "pending"],
  ]);
  expect(groupBefore?.status).toBe("pending");
  expect(groupBefore?.message.toolStatus).toBe("running");
  expect(groupBefore?.message.toolStartedAtMs).toBe(4_000);
  expect(utilityBefore?.id).toBe("util-job");
  expect(utilityBefore?.status).toBe("pending");

  const finished = reduceToolEvents([
    closeDone,
    failRead,
    { ...liveRead, toolStatus: "completed", toolError: false, toolExitCode: 0, toolCompletedAtMs: 5_000, toolResult: "done" },
    utilityJob,
  ]);
  expect(finished).toHaveLength(2);
  const groupAfter = finished[0]?.kind === "tool" ? finished[0].event : null;
  expect(groupAfter?.status).toBe("error");
  expect(groupAfter?.exitCode).toBe(2);
  expect(groupAfter?.message.toolStatus).toBe("failed");
  expect(groupAfter?.message.toolCompletedAtMs).toBe(5_000);
  expect(finished[1]?.kind === "tool" && finished[1].event.status).toBe("pending");
});

test("delayed ranged snapshot supersedes matching running rows while preserving unseen live rows, bounds, gap rebases and mixed-unit controls", () => {
  const runningA: NormalizedChatMessage = {
    id: "tool-A", type: "tool_call", content: "", toolId: "tool-A", toolKind: "command",
    toolName: "commandExecution", toolInput: { command: "echo A" },
    toolStatus: "running", toolStartedAtMs: 1_000, toolResult: "partial", seq: 1, timestamp: at(1),
  };
  const terminalA: NormalizedChatMessage = {
    ...runningA, toolStatus: "completed", toolExitCode: 0, toolError: false,
    toolCompletedAtMs: 2_000, toolResult: "done A",
  };
  const uniqueLiveToolB: NormalizedChatMessage = {
    id: "tool-B", type: "tool_call", content: "", toolId: "tool-B", toolKind: "command",
    toolName: "commandExecution", toolInput: { command: "echo B" },
    toolStatus: "running", toolStartedAtMs: 3_000, seq: 2, timestamp: at(3),
  };
  const uniqueLiveResultB: NormalizedChatMessage = {
    id: "tool-B:result", type: "tool_result", content: "done B", toolId: "tool-B",
    toolExitCode: 0, toolCompletedAtMs: 3_500, seq: 3, timestamp: at(4),
  };
  const uniqueLiveUser: NormalizedChatMessage = {
    id: "user-live", type: "user", content: "follow up", seq: 4, timestamp: at(5),
  };

  // Mixed live [old running A, later unique B + result + user] before delayed ranged snapshot [terminal A only].
  const state = reduceTranscript(createTranscriptState(), {
    kind: "delta", authority, range: null,
    rows: [runningA, uniqueLiveToolB, uniqueLiveResultB, uniqueLiveUser],
  }).state;
  const caughtUp = reduceTranscript(state, {
    kind: "snapshot", authority, range: { start: 0, end: 200, unit: "bytes" },
    rows: [terminalA],
  });
  expect(caughtUp.outcome).toBe("adopted");
  const rows = projectTranscript(caughtUp.state, [], "source").rows;
  expect(rows.map(row => row.id)).toEqual(["tool-A", "tool-B", "tool-B:result", "user-live"]);
  expect(rows.filter(row => row.id === "tool-A")).toHaveLength(1);
  expect(rows[0]?.toolStatus).toBe("completed");
  const reduced = reduceToolEvents(rows);
  expect(reduced).toHaveLength(2);
  const run = reduced[0]?.kind === "tool" ? reduced[0].event : undefined;
  expect(run?.status).toBe("success");
  expect(run?.toolRun?.members.map(member => [member.message.id, member.status])).toEqual([
    ["tool-A", "success"],
    ["tool-B", "success"],
  ]);
  expect(reduced[1]?.kind === "message" && reduced[1].message.id).toBe("user-live");

  // Changed sessionBindingNonce control: neither terminal A nor unseen live B leaks into the new nonce.
  const rotated = reduceTranscript(caughtUp.state, {
    kind: "snapshot",
    authority: { ...authority, sessionBindingNonce: "binding-next" },
    range: { start: 0, end: 120, unit: "bytes" },
    rows: [{ id: "fresh-only", type: "assistant", content: "new binding", seq: 1, timestamp: at(10) }],
  });
  expect(rotated.outcome).toBe("rotated");
  expect(projectTranscript(rotated.state, [], "source").rows.map(row => row.id)).toEqual(["fresh-only"]);

  // Mixed-unit control (items -> bytes): never compares offsets numerically, rebases pre-window rows, keeps later unique B.
  const preWindow: NormalizedChatMessage = { id: "pre-window", type: "assistant", content: "old", seq: 0, timestamp: at(0) };
  const itemsMixed = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 200, unit: "items" },
    rows: [preWindow, runningA, uniqueLiveToolB],
  }).state;
  const itemsToBytes = reduceTranscript(itemsMixed, {
    kind: "snapshot", authority, range: { start: 500, end: 1_000, unit: "bytes" },
    rows: [terminalA],
  });
  expect(itemsToBytes.outcome).toBe("adopted");
  expect(transcriptOffsetKind(itemsToBytes.state)).toBe("bytes");
  expect(transcriptBackfillCursor(itemsToBytes.state)).toBe(500);
  expect(transcriptCommittedEnd(itemsToBytes.state)).toBe(1_000);
  expect(projectTranscript(itemsToBytes.state, [], "source").rows.map(row => [row.id, row.toolStatus])).toEqual([
    ["tool-A", "completed"],
    ["tool-B", "running"],
  ]);

  // Mixed-unit control (bytes -> items): adopts cleanly and preserves later unique B without comparing units.
  const bytesMixed = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 400, unit: "bytes" },
    rows: [preWindow, runningA, uniqueLiveToolB],
  }).state;
  const bytesToItems = reduceTranscript(bytesMixed, {
    kind: "snapshot", authority, range: { start: 50, end: 51, unit: "items" },
    rows: [terminalA],
  });
  expect(bytesToItems.outcome).toBe("adopted");
  expect(transcriptOffsetKind(bytesToItems.state)).toBe("items");
  expect(transcriptBackfillCursor(bytesToItems.state)).toBe(50);
  expect(transcriptCommittedEnd(bytesToItems.state)).toBe(null);
  expect(projectTranscript(bytesToItems.state, [], "source").rows.map(row => [row.id, row.toolStatus])).toEqual([
    ["tool-A", "completed"],
    ["tool-B", "running"],
  ]);

  // Legitimate disjoint forward bytes jump evicts stale pre-gap ranged and pre-gap unranged rows.
  const preGap = reduceTranscript(
    reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority, range: { start: 0, end: 100, unit: "bytes" }, rows: [preWindow],
    }).state,
    { kind: "delta", authority, range: null, rows: [runningA, uniqueLiveToolB] },
  ).state;
  const tailRow: NormalizedChatMessage = { id: "post-gap", type: "assistant", content: "tail", seq: 20, timestamp: at(40) };
  const jumped = reduceTranscript(preGap, {
    kind: "snapshot", authority, range: { start: 5_000, end: 6_000, unit: "bytes" }, rows: [tailRow],
  });
  expect(jumped.outcome).toBe("adopted");
  expect(transcriptBackfillCursor(jumped.state)).toBe(5_000);
  expect(projectTranscript(jumped.state, [], "source").rows.map(row => row.id)).toEqual(["post-gap"]);

  // Retention bound trims excess unseen live tail rows kept across a ranged snapshot.
  const manyLive = reduceTranscript(createTranscriptState(), {
    kind: "delta", authority, range: null,
    rows: [
      { id: "live-1", type: "assistant", content: "1", seq: 1, timestamp: at(1) },
      { id: "live-2", type: "assistant", content: "2", seq: 2, timestamp: at(2) },
      { id: "live-3", type: "assistant", content: "3", seq: 3, timestamp: at(3) },
    ],
  }, 10).state;
  const bounded = reduceTranscript(manyLive, {
    kind: "snapshot", authority, range: { start: 0, end: 100, unit: "bytes" }, rows: [terminalA],
  }, 2);
  expect(bounded.state.evictedOlder).toBe(1);
  expect(projectTranscript(bounded.state, [], "source").rows.map(row => row.id)).toEqual(["tool-A", "live-2", "live-3"]);
});

test("merge requires explicit terminal proof and allows explicit authoritative edits/reverts while blocking provably stale replays", () => {
  // Bare toolError: false alone is NOT terminal outcome proof; a subsequent running update is accepted.
  const bareNoError: NormalizedChatMessage = {
    id: "cmd-bare", type: "tool_call", content: "", toolId: "cmd-bare", toolKind: "command",
    sourceSessionId: "thread", toolFlowId: "flow-1", toolError: false,
  };
  const runningUpdate: NormalizedChatMessage = {
    ...bareNoError, toolStatus: "running", toolError: undefined, toolStartedAtMs: 1_000,
  };
  expect(reconcileRow(bareNoError, runningUpdate, "delta").toolStatus).toBe("running");

  // Explicit terminal proof (e.g. toolExitCode or toolInput.status) resists late running updates within exact authority.
  const explicitExit: NormalizedChatMessage = { ...bareNoError, toolExitCode: 0 };
  expect(reconcileRow(explicitExit, runningUpdate, "delta").toolExitCode).toBe(0);
  expect(reconcileRow(explicitExit, runningUpdate, "delta").toolStatus).toBeUndefined();

  // Different turn/flow authority never blocks an incoming running call.
  const otherFlowRunning: NormalizedChatMessage = { ...runningUpdate, toolFlowId: "flow-2" };
  expect(reconcileRow(explicitExit, otherFlowRunning, "delta").toolStatus).toBe("running");

  // Explicit authoritative edit/revert in a snapshot wins even when the new text is a strict prefix of old text.
  const fullReply: NormalizedChatMessage = {
    id: "edit-1", type: "assistant", content: "Hello world", seq: 4, timestamp: at(4), sourceSessionId: "thread",
  };
  const revertedPrefix: NormalizedChatMessage = {
    ...fullReply, content: "Hello",
  };
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 100, unit: "bytes" }, rows: [fullReply],
  }).state;
  state = reduceTranscript(state, {
    kind: "snapshot", authority, range: { start: 0, end: 120, unit: "bytes" }, rows: [revertedPrefix],
  }).state;
  expect(projectTranscript(state, [], "source").rows[0]?.content).toBe("Hello");

  // Explicit newer delta edit/revert (newer timestamp or newer seq) also wins without reviving old content.
  const newerSeqRevert = reconcileRow(fullReply, { ...revertedPrefix, seq: 5 }, "delta");
  expect(newerSeqRevert.content).toBe("Hello");
  const newerTimeRevert = reconcileRow(fullReply, { ...revertedPrefix, seq: 0, timestamp: at(9) }, "delta");
  expect(newerTimeRevert.content).toBe("Hello");

  // Provably stale delta replay (older timestamp or equal timestamp with <= seq) does not truncate complete text.
  expect(reconcileRow(fullReply, { ...revertedPrefix, timestamp: at(3), seq: 9 }, "delta").content).toBe("Hello world");
  expect(reconcileRow(fullReply, { ...revertedPrefix, timestamp: at(4), seq: 4 }, "delta").content).toBe("Hello world");
});

test("unranged replay and in-place updates of committed IDs keep source order, group identity, still-pending B and remount parity", () => {
  const runningA: NormalizedChatMessage = {
    id: "A", type: "tool_call", content: "", toolId: "A", toolKind: "command",
    toolName: "exec_command", toolInput: { command: "Get-Content receipt-A.json", commandBatchId: "files" },
    toolStatus: "running", seq: 1, timestamp: at(1), toolStartedAtMs: 1_000,
  };
  const terminalA: NormalizedChatMessage = {
    ...runningA, toolStatus: "completed", toolExitCode: 0, toolCompletedAtMs: 5_000,
    toolResult: "Sanitized receipt A complete",
  };
  const runningB: NormalizedChatMessage = {
    id: "B", type: "tool_call", content: "", toolId: "B", toolKind: "command",
    toolName: "exec_command", toolInput: { command: "Get-Content live-B.log", commandBatchId: "files" },
    toolStatus: "running", seq: 2, timestamp: at(2), toolStartedAtMs: 1_000,
  };
  const snapshotA = {
    kind: "snapshot" as const, authority, range: { start: 0, end: 90, unit: "bytes" as const }, rows: [terminalA],
  };

  // Exact 4-step DEV replay sequence: live [A, B], delayed [0,90) terminal A, duplicate snapshot, stale running A replay.
  let state = reduceTranscript(createTranscriptState(), {
    kind: "delta", authority, range: null, rows: [runningA, runningB],
  }).state;
  state = reduceTranscript(state, snapshotA).state;
  state = reduceTranscript(state, snapshotA).state;
  state = reduceTranscript(state, {
    kind: "delta", authority, range: null, rows: [runningA],
  }).state;

  const assertOrderAndGroup = (target: ReturnType<typeof createTranscriptState>, expectedIds: string[]) => {
    const rows = projectTranscript(target, [], "source").rows;
    expect(rows.map(row => row.id)).toEqual(expectedIds);
    const [groupItem] = reduceToolEvents(rows);
    expect(groupItem?.kind).toBe("tool");
    const group = groupItem?.kind === "tool" ? groupItem.event : null;
    expect(group?.id).toBe("A:commands");
    expect(group?.status).toBe("pending");
    expect(group?.message.toolStatus).toBe("running");
    expect(group?.commandBatch?.map(member => [member.id, member.status, member.message.toolStatus])).toEqual([
      ["A", "success", "completed"],
      ["B", "pending", "running"],
    ]);
  };

  expect(state.segments.map(segment => segment.rows.map(row => row.id))).toEqual([["A"], ["B"]]);
  assertOrderAndGroup(state, ["A", "B"]);

  // Same ID genuinely updated in place at its committed position while B stays pending, plus a fresh sibling row C.
  const freshC: NormalizedChatMessage = {
    id: "C", type: "assistant", content: "still working", seq: 3, timestamp: at(3),
  };
  let genuine = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 90, unit: "bytes" }, rows: [runningA],
  }).state;
  genuine = reduceTranscript(genuine, {
    kind: "delta", authority, range: null, rows: [runningB],
  }).state;
  genuine = reduceTranscript(genuine, {
    kind: "delta", authority, range: null, rows: [terminalA, freshC],
  }).state;
  expect(genuine.segments.map(segment => segment.rows.map(row => row.id))).toEqual([["A"], ["B", "C"]]);
  assertOrderAndGroup(genuine, ["A", "B", "C"]);
  expect(projectTranscript(genuine, [], "source").rows[0]?.toolResult).toBe(terminalA.toolResult);

  // Remount parity: fresh snapshot hydration and delayed snapshot + live B + stale replay A match exact order and group.
  const remountFull = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 180, unit: "bytes" }, rows: [terminalA, runningB],
  }).state;
  assertOrderAndGroup(remountFull, ["A", "B"]);

  let remountSplit = reduceTranscript(createTranscriptState(), snapshotA).state;
  remountSplit = reduceTranscript(remountSplit, {
    kind: "delta", authority, range: null, rows: [runningB],
  }).state;
  remountSplit = reduceTranscript(remountSplit, {
    kind: "delta", authority, range: null, rows: [runningA],
  }).state;
  assertOrderAndGroup(remountSplit, ["A", "B"]);
});
