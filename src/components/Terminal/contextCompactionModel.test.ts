import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { reduceToolEvents } from "@codeterm/chat-core";
import { compactionPhase, emptyCompactionHistory, observeCompaction, projectCompactionRows, reconcileCompactionRows, type CompactionHistory } from "./contextCompactionModel";
import { createCompactionStore, type CompactionPersistence } from "./contextCompactionStore";

const start = { phase: "compacting" as const, at: 1_800_000_000_000, id: "compact-1", afterId: "a" };
const rows: NormalizedChatMessage[] = [
  { id: "a", type: "assistant", content: "opaque first" },
  { id: "b", type: "assistant", content: "opaque second" },
];

test("cached completed compactions do not populate an empty transcript", () => {
  const history: CompactionHistory = {
    compacting: false,
    rows: [
      { id: "saved-1", afterId: "older-row", startedAt: 10, endedAt: 20, state: "completed" },
      { id: "saved-2", afterId: null, startedAt: 30, endedAt: 40, state: "completed" },
    ],
  };
  assert.deepEqual(projectCompactionRows([], history), []);
});

test("legacy observation stays out of the transcript while running and settles at its last anchor", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  assert.equal(observeCompaction(started, { ...start, id: "duplicate" }), started);
  assert.deepEqual(projectCompactionRows(rows, started).map((row) => row.id), ["a", "b"]);
  const advanced = observeCompaction(started, { ...start, afterId: "b" });
  const finished = observeCompaction(advanced, { ...start, phase: "other", at: start.at + 2000, afterId: "b" });
  assert.deepEqual(finished.rows[0], { id: "compact-1", afterId: "b", startedAt: start.at, endedAt: start.at + 2000, state: "completed" });
  assert.deepEqual(projectCompactionRows([...rows, { id: "c", type: "assistant", content: "later" }], finished).map((row) => row.id), ["a", "b", "compact-1", "c"]);
});

test("unknown state does not end compaction, errors do, and repeated failures are inert", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  assert.equal(observeCompaction(started, { ...start, phase: "unknown" }), started);
  const failed = observeCompaction(started, { ...start, phase: "failed", at: start.at + 20 });
  assert.equal(failed.rows[0].state, "failed");
  assert.equal(observeCompaction(failed, { ...start, phase: "failed" }), failed);
  assert.equal(reconcileCompactionRows(failed, [{ id: "provider", type: "system", content: "", timelineMarker: { kind: "context_compaction" } }], start.at + 30), failed);
});

test("provider completion keeps its own identity without a synthetic duplicate", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  const messages: NormalizedChatMessage[] = [rows[0], { id: "provider", type: "system", content: "", timelineMarker: { kind: "context_compaction" } }, rows[1]];
  const completed = reconcileCompactionRows(started, messages, start.at + 500);
  assert.equal(completed.rows[0].state, "completed");
  assert.equal(completed.rows[0].providerRowId, "provider");
  assert.deepEqual(projectCompactionRows(messages, completed).map((row) => row.id), ["a", "provider", "b"]);
  assert.equal(reconcileCompactionRows(completed, messages, start.at + 900), completed);
  assert.equal(observeCompaction(completed, start), completed);
});

test("reload deduplicates active and completed rows before accepting phase observations", async () => {
  const saved = new Map<string, CompactionHistory>();
  const persistence: CompactionPersistence = {
    async load(key) { return structuredClone(saved.get(key) ?? emptyCompactionHistory); },
    async save(key, next) { saved.set(key, structuredClone(next)); },
  };
  const first = createCompactionStore(persistence, () => start.at, () => "stable");
  await first.observe("own-session", "compacting", "a");
  assert.equal(saved.get("own-session")?.rows.length, 0);
  const restored = createCompactionStore(persistence, () => start.at + 100, () => "duplicate");
  await restored.observe("own-session", "compacting", "a");
  assert.deepEqual(restored.get("own-session").rows.map((row) => row.id), ["duplicate"]);
  await restored.observe("own-session", "other", "a");
  const reopened = createCompactionStore(persistence);
  await reopened.hydrate("own-session");
  assert.equal(reopened.get("own-session").rows.length, 1);
  assert.equal(reopened.get("own-session").rows[0].state, "completed");
  await reopened.hydrate("foreign-session");
  assert.equal(reopened.get("foreign-session").rows.length, 0);
});

test("a runtime error after provider completion still fails the active compaction", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  const completed = reconcileCompactionRows(started, [rows[0], { id: "provider", type: "system", content: "", timelineMarker: { kind: "context_compaction" } }], start.at + 30);
  const failed = observeCompaction(completed, { ...start, phase: "failed", at: start.at + 40 });
  assert.equal(failed.rows[0].state, "failed");
  assert.equal(failed.rows[0].providerRowId, "provider");
});

test("distinct compactions remain distinct even without intervening messages", () => {
  let history: CompactionHistory = observeCompaction(emptyCompactionHistory, start);
  history = observeCompaction(history, { ...start, phase: "other", at: start.at + 10 });
  history = observeCompaction(history, { ...start, id: "compact-2", at: start.at + 20 });
  const projected = projectCompactionRows([rows[0]], history);
  assert.deepEqual(projected.map((row) => row.id), ["a", "compact-1"]);
  assert.equal(reduceToolEvents(projected).length, 2);
});

test("a paged window cannot move a historical marker into an unrelated older or newer page", () => {
  const history = observeCompaction(observeCompaction(emptyCompactionHistory, start), { ...start, phase: "other", at: start.at + 1000 });
  const old: NormalizedChatMessage[] = [{ id: "old", type: "assistant", content: "old", timestamp: String(start.at - 10000) }];
  assert.deepEqual(projectCompactionRows(old, history), old);
  const newer: NormalizedChatMessage[] = [{ id: "newer", type: "assistant", content: "newer", timestamp: String(start.at + 60_000) }];
  assert.deepEqual(projectCompactionRows(newer, history), newer);
  const withProvider = reconcileCompactionRows(history, [
    rows[0],
    { id: "provider-old", type: "system", content: "", timelineMarker: { kind: "context_compaction" }, timestamp: String(start.at + 500) },
  ], start.at + 500);
  assert.deepEqual(projectCompactionRows(newer, withProvider), newer);
});

test("a completed observation ignores a tail anchor newer than the compaction", () => {
  const before = { ...rows[0], timestamp: String(start.at - 1) };
  const newer = { ...rows[1], timestamp: String(start.at + 60_000) };
  const running = observeCompaction(emptyCompactionHistory, start);
  const history = observeCompaction(running, { ...start, afterId: newer.id, phase: "other", at: start.at + 1000 });
  assert.deepEqual(projectCompactionRows([before, newer], running).map(row => row.id), ["a", "b"]);
  assert.deepEqual(projectCompactionRows([before, newer], history).map(row => row.id), ["a", "compact-1", "b"]);
  assert.deepEqual(projectCompactionRows([newer], history), [newer]);
});

test("a completed observation preserves its anchor across small host and viewer clock differences", () => {
  const before = { ...rows[0], timestamp: String(start.at - 1) };
  const anchor = { ...rows[1], timestamp: String(start.at + 2_000) };
  const history = observeCompaction(observeCompaction(emptyCompactionHistory, start),
    { ...start, afterId: anchor.id, phase: "other", at: start.at + 1000 });
  assert.deepEqual(projectCompactionRows([before, anchor], history).map(row => row.id), ["a", "b", "compact-1"]);
  assert.deepEqual(projectCompactionRows([before], history), [before]);
});

test("reconciled provider compaction keeps /compact before the marker and preserves its expandable summary", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  const messages: NormalizedChatMessage[] = [
    rows[0],
    { id: "compact-cmd", type: "user", content: "/compact", timestamp: String(start.at + 10) },
    {
      id: "provider-cmp",
      type: "system",
      systemSubtype: "compact_boundary",
      timelineMarker: { kind: "context_compaction" },
      content: "Summary carried by provider.",
      isCompactSummary: true,
      collapsed: true,
      timestamp: String(start.at + 20),
    },
  ];
  const completed = reconcileCompactionRows(started, messages, start.at + 50);
  const projected = projectCompactionRows(messages, completed);
  assert.deepEqual(projected.map((row) => row.id), ["a", "compact-cmd", "provider-cmp"]);
  assert.equal(projected[2].isCompactSummary, true);
  assert.equal(projected[2].collapsed, true);
  assert.equal(projected[2].content, "Summary carried by provider.");
});

test("interrupted compaction maps to cancelled and removes the running divider instead of marking it completed", () => {
  assert.equal(compactionPhase({ state: "working", phase: "compacting" }), "compacting");
  assert.equal(compactionPhase({ state: "idle", phase: "interrupted" }), "cancelled");
  assert.equal(compactionPhase({ state: "idle", phase: "failed" }), "failed");
  assert.equal(compactionPhase({ state: "idle" }), "other");
  assert.equal(compactionPhase(null), "unknown");

  const started = observeCompaction(emptyCompactionHistory, start);
  assert.equal(started.compacting, true);
  assert.equal(started.rows.length, 1);
  assert.equal(started.rows[0].state, "running");

  const cancelled = observeCompaction(started, { ...start, phase: "cancelled", at: start.at + 400 });
  assert.equal(cancelled.compacting, false);
  assert.deepEqual(cancelled.rows, []);
  assert.deepEqual(projectCompactionRows(rows, cancelled).map((row) => row.id), ["a", "b"]);
  assert.equal(observeCompaction(cancelled, { ...start, phase: "cancelled", at: start.at + 500 }), cancelled);
});

test("late provider boundaries replace completed and failed fallbacks regardless of peer clock", () => {
  for (const phase of ["other", "failed"] as const) {
    const history = observeCompaction(observeCompaction(emptyCompactionHistory, start),
      { ...start, phase, at: start.at + 180_000 });
    for (const timestamp of [start.at + 196_000, start.at + 3_600_000, start.at - 3_600_000]) {
      const boundary: NormalizedChatMessage = { id: "late-provider", type: "system", content: "Opaque summary.",
        timestamp: String(timestamp), isCompactSummary: true, timelineMarker: { kind: "context_compaction" } };
      const messages = [rows[0], boundary, rows[1]];
      const reconciled = reconcileCompactionRows(history, messages, start.at + 200_000);
      assert.equal(reconciled.rows[0].providerRowId, boundary.id);
      assert.deepEqual(projectCompactionRows(messages, reconciled), messages);
      assert.deepEqual(projectCompactionRows(messages, history), messages);
    }
  }
});

test("ordered provider boundaries keep consecutive compactions distinct and paged anchors local", () => {
  const boundary = (id: string): NormalizedChatMessage => ({ id, type: "system", content: id,
    timestamp: String(start.at + 196_000), timelineMarker: { kind: "context_compaction" } });
  const first = boundary("first-provider");
  const second = boundary("second-provider");
  for (const sharedAnchor of [false, true]) {
    const history: CompactionHistory = { compacting: false, rows: [
      { id: "first-fallback", afterId: "a", startedAt: start.at, endedAt: start.at + 180_000, state: "failed" },
      { id: "second-fallback", afterId: sharedAnchor ? "a" : "b", startedAt: start.at + 181_000, endedAt: start.at + 190_000, state: "completed" },
    ] };
    const messages = sharedAnchor ? [rows[0], first, second, rows[1]] : [rows[0], first, rows[1], second];
    const reconciled = reconcileCompactionRows(history, messages, start.at + 200_000);
    assert.deepEqual(reconciled.rows.map(row => row.providerRowId), [first.id, second.id]);
    assert.deepEqual(projectCompactionRows(messages, history), messages);
    assert.deepEqual(projectCompactionRows([rows[0], first], reconciled), [rows[0], first]);
    assert.deepEqual(projectCompactionRows([rows[sharedAnchor ? 0 : 1], second], reconciled), [rows[sharedAnchor ? 0 : 1], second]);
    if (sharedAnchor) {
      assert.deepEqual(projectCompactionRows([rows[0], first], history).map(row => row.id), ["a", first.id, "second-fallback"]);
    }
    if (!sharedAnchor) {
      assert.deepEqual(projectCompactionRows([rows[1], second], history), [rows[1], second]);
      assert.equal(reconcileCompactionRows(history, [rows[0], rows[1], second], start.at + 200_000).rows[0].providerRowId, undefined);
    }
  }
});
