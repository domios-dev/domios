import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { reduceToolEvents } from "@codeterm/chat-core";
import { compactionPhase, emptyCompactionHistory, observeCompaction, projectCompactionRows, reconcileCompactionRows, type CompactionHistory } from "./contextCompactionModel";
import { createCompactionStore, type CompactionPersistence } from "./contextCompactionStore";
import { compactionCopy } from "../../../packages/chat-ui/src/compactionCopy";
import { runtimeCompactionStatus, setLocaleRuntime } from "@codeterm/chat-core";
import ruDict from "../../i18n/locales/ru.json";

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

test("compaction starts once, remains last while running, and settles at its last anchor", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  assert.equal(observeCompaction(started, { ...start, id: "duplicate" }), started);
  assert.deepEqual(projectCompactionRows(rows, started).map((row) => row.id), ["a", "b", "compact-1"]);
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

test("provider completion replaces its running row once without moving its identity", () => {
  const started = observeCompaction(emptyCompactionHistory, start);
  const messages: NormalizedChatMessage[] = [rows[0], { id: "provider", type: "system", content: "", timelineMarker: { kind: "context_compaction" } }, rows[1]];
  const completed = reconcileCompactionRows(started, messages, start.at + 500);
  assert.equal(completed.rows[0].state, "completed");
  assert.equal(completed.rows[0].providerRowId, "provider");
  assert.deepEqual(projectCompactionRows(messages, completed).map((row) => row.id), ["a", "compact-1", "b"]);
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
  const restored = createCompactionStore(persistence, () => start.at + 100, () => "duplicate");
  await restored.observe("own-session", "compacting", "a");
  assert.deepEqual(restored.get("own-session").rows.map((row) => row.id), ["stable"]);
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
  assert.deepEqual(projected.map((row) => row.id), ["a", "compact-1", "compact-2"]);
  assert.equal(reduceToolEvents(projected).length, 3);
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
  assert.deepEqual(projectCompactionRows([before, newer], running).map(row => row.id), ["a", "b", "compact-1"]);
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
  assert.deepEqual(projected.map((row) => row.id), ["a", "compact-cmd", "compact-1"]);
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
test("an injected clock keeps long live compaction quiet in English and Russian, with Stop only for waiting messages", () => {
  const startedAt = 1_800_000_000_000;
  const clock = () => startedAt + 196_000;
  const running = { state: "running" as const, startedAt };
  try {
    setLocaleRuntime("en", null);
    assert.equal(compactionCopy(running, clock()).label, "Compacting the conversation, 3 min");
    assert.equal(compactionCopy(running, clock()).detail, null);
    const unknown = { ...running, state: "unknown" as const };
    assert.doesNotMatch(compactionCopy(unknown, clock()).detail!, /Stop/);
    assert.match(compactionCopy({ ...unknown, waiting: true }, clock()).detail!, /Stop/);
    setLocaleRuntime("ru", ruDict);
    assert.equal(compactionCopy(running, clock()).label, "Сжимаю разговор, 3 мин");
    assert.doesNotMatch(compactionCopy(unknown, clock()).detail!, /Stop|Остановить/);
    assert.match(compactionCopy({ ...unknown, waiting: true }, clock()).detail!, /Остановить/);
  } finally { setLocaleRuntime("en", null); }
});

test("a runtime status replaces its unknown outcome and exact provider echo without losing identity", () => {
  const status = (state: string): NormalizedChatMessage => ({
    id: "runtime-compaction", type: "system", content: "opaque source fallback", systemSubtype: "compaction_status",
    toolInput: { state, startedAt: start.at, endedAt: state === "running" ? null : start.at + 917_000, waiting: state === "unknown", completionId: state === "completed" ? "native-boundary" : null },
  });
  const oldObservation = observeCompaction(observeCompaction(emptyCompactionHistory, start), { ...start, phase: "failed", at: start.at + 180_000 });
  const live = projectCompactionRows([...rows, status("running")], oldObservation);
  assert.equal(live.length, 3);
  assert.equal(live[2].contextCompaction?.state, "running");
  const unknown = projectCompactionRows([...rows, status("unknown")], oldObservation);
  assert.equal(unknown[2].id, live[2].id);
  const completed = projectCompactionRows([...rows, status("completed"), { id: "native-boundary", type: "system", content: "opaque original summary", isCompactSummary: true, timelineMarker: { kind: "context_compaction" } }], oldObservation);
  assert.equal(completed.length, 3);
  assert.equal(completed[2].id, live[2].id);
  assert.equal(runtimeCompactionStatus(completed[2])?.state, "completed");
  assert.equal(runtimeCompactionStatus(completed[2])?.waiting, undefined);
  assert.equal(completed[2].content, "opaque original summary");
  assert.equal(completed[2].isCompactSummary, true);
  assert.equal(completed[2].sourceMessageId, "native-boundary");
});
