import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptChange, HostTranscriptPage, HostTranscriptRow } from "./hostTranscript";
import { beginHostAttach, beginHostBackfill, beginHostNewer, closeHostList, createHostList, detachHostList, focusHostList, HOST_LOADED_ROW_LIMIT, HOST_MAX_LOADED_ROWS, receiveHostBackfill, receiveHostNewer, receiveHostChange,
  receiveHostPage, receiveHostCatchup, resolveHostRowTarget } from "./hostTranscriptModel";
import { HostTranscriptReader, HostTranscriptUnavailableError, type HostTranscriptPort } from "./hostTranscriptReader";
import { liveRowHash, liveRowHashHex } from "./liveRowAppend";

const row = (id: string, seq: number, content = "opaque"): HostTranscriptRow => ({ id, seq, type: "assistant", content });
const page = (rows: HostTranscriptRow[], revision = 1, epoch = "epoch-A", start = 10, end = 20): HostTranscriptPage =>
  ({ epoch, revision, rows, start, end, older: "available" });
const change = (revision: number, upserts: HostTranscriptRow[] = [], epoch = "epoch-A"): HostTranscriptChange =>
  ({ epoch, revision, upserts, removals: [], appends: [] });
const unavailableTarget: HostTranscriptPort["around"] = async () => ({ kind: "unavailable", reason: "not_found" });
function attached(rows: HostTranscriptRow[], revision = 1) {
  const state = beginHostAttach(createHostList());
  return receiveHostPage(state, state.generation, page(rows, revision));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

test("attach keeps the old picture, then publishes the page plus newer buffered changes in one list", () => {
  const old = attached([row("old", 99)]);
  let pending = beginHostAttach(old);
  pending = receiveHostChange(pending, change(3, [row("answer", 2, "newer")]));
  assert.equal(pending.rows, old.rows);
  const next = receiveHostPage(pending, pending.generation, page([row("answer", 2), row("input", 1)], 2));
  assert.deepEqual(next.rows.map(value => [value.id, value.content]), [["input", "opaque"], ["answer", "newer"]]);
  assert.equal(next.revision, 3);
});

test("stale revisions and foreign epochs cannot change a list; a revision gap keeps the picture and requests attach", () => {
  const state = attached([row("input", 1)]);
  assert.equal(receiveHostChange(state, change(1, [row("wrong", 2)])), state);
  assert.equal(receiveHostChange(state, change(2, [row("foreign", 2)], "epoch-B")), state);
  const gap = receiveHostChange(state, change(3, [row("unproven", 2)]));
  assert.equal(gap.phase, "resync"); assert.equal(gap.rows, state.rows);
  assert.equal(gap.olderBoundarySeq, null);
  assert.equal(receiveHostChange(state, change(3)).phase, "resync", "an empty gap marker still requires the missing mutation");
  const cut = receiveHostChange(beginHostAttach(state), change(3));
  assert.equal(receiveHostPage(cut, cut.generation, page([row("input", 1)], 2)).phase, "attached");
  const pending = receiveHostChange(beginHostAttach(state), change(4, [row("gap", 3)]));
  const after = receiveHostPage(pending, pending.generation, page([row("replacement", 2)], 2));
  assert.equal(after.phase, "resync"); assert.equal(after.rows, state.rows);
});

test("a quiet source replacement during the deferred first page cannot leave the first reader at the previous epoch", async () => {
  let subscriber: ((event: HostTranscriptChange) => void) | undefined;
  const captured = deferred<void>(), firstPage = deferred<HostTranscriptPage>();
  let requests = 0;
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe(changed) { subscriber = changed; return () => { if (subscriber === changed) subscriber = undefined; }; },
    async page() {
      requests++;
      if (requests === 1) { captured.resolve(); return { kind: "page", page: await firstPage.promise }; }
      return { kind: "page", page: page([row("current-B", 1)], 1, "epoch-B") };
    },
    async backfill() { return page([]); }, async newer() { return page([]); },
  };
  const reader = new HostTranscriptReader(port), painted: string[][] = [];
  reader.subscribe(() => { painted.push(reader.snapshot().rows.map(value => value.id)); });
  const attaching = reader.attach();
  await captured.promise;
  subscriber?.(change(1, [row("event-B-not-adopted", 1)], "epoch-B"));
  firstPage.resolve(page([row("old-A", 1)], 1, "epoch-A"));
  await attaching;
  assert.equal(requests, 2);
  assert.equal(reader.snapshot().epoch, "epoch-B");
  assert.deepEqual(painted, [[], ["current-B"]]);
  reader.close();
});

for (const mode of ["foreign", "same-cut", "new-cut"] as const) test(`a contiguous pending row attaches once with kept-picture provenance=${mode}`, async () => {
  let subscriber!: (event: HostTranscriptChange) => void;
  let starts = 0;
  const pending = { ...page([], 4, mode === "foreign" ? "unbound-owner" : "epoch-A", 0, 0), older: "complete" as const };
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe(changed) { subscriber = changed; return () => {}; },
    async page() { starts++; return { kind: "page", page: pending, pending: true }; },
    async backfill() { return page([]); }, async newer() { return page([]); },
  };
  const reader = new HostTranscriptReader(port, attached([row("kept", -1)], mode === "same-cut" ? 4 : 1));
  const retained = mode === "same-cut" ? ["kept"] : [];
  const publications: { phase: string; ids: string[] }[] = [];
  reader.subscribe(() => publications.push({ phase: reader.snapshot().phase, ids: reader.snapshot().rows.map(value => value.id) }));
  try {
    await reader.attach();
    assert.equal(reader.snapshot().phase, "pending");
    subscriber(change(4, [row("stale", 0)], pending.epoch));
    assert.equal(reader.snapshot().phase, "pending");
    subscriber(change(5, [row("first-input", 0)], pending.epoch));
    assert.equal(starts, 1);
    assert.equal(reader.snapshot().phase, "attached");
    assert.equal(reader.snapshot().epoch, pending.epoch);
    assert.equal(reader.snapshot().revision, 5);
    assert.deepEqual(publications, [
      { phase: "attaching", ids: ["kept"] }, { phase: "pending", ids: ["kept"] },
      { phase: "attached", ids: [...retained, "first-input"] },
    ]);
    subscriber(change(6, [row("answer", 1)], pending.epoch));
    assert.deepEqual(reader.snapshot().rows.map(value => value.id), [...retained, "first-input", "answer"]);
  } finally { reader.close(); }
});

test("an epoch replacement accepts a restarted revision but refuses old answers and old jump targets", () => {
  const old = attached([row("same-id", 1)]);
  const target = { epoch: "epoch-A", id: "same-id" };
  const pending = beginHostAttach(old);
  const next = receiveHostPage(pending, pending.generation, page([row("same-id", 1, "different visit")], 0, "epoch-B"));
  assert.equal(resolveHostRowTarget(next, target), "gone");
  assert.equal(resolveHostRowTarget(next, { epoch: "epoch-B", id: "unloaded" }), "host-required");
  assert.equal(receiveHostPage(next, pending.generation, page([row("stale", 3)])), next);
  assert.equal(receiveHostChange(next, change(20, [row("stale", 3)])), next);
});

test("a delayed backfill cannot undo a live upsert or removal and releases its version history", () => {
  const begin = beginHostBackfill(attached([row("updated", 12), row("removed", 13)]));
  assert.ok(begin.token);
  const changed = receiveHostChange(begin.state, { ...change(2, [row("updated", 12, "current")]), removals: ["removed"] });
  const next = receiveHostBackfill(changed, begin.token, page([row("older", 1), row("updated", 12), row("removed", 13)], 1, "epoch-A", 0, 10));
  assert.deepEqual(next.rows.map(value => [value.id, value.content]), [["older", "opaque"], ["updated", "current"]]);
  assert.equal(next.removals.size, 0); assert.equal(next.backfills.size, 0);
  const rotated = beginHostAttach(changed);
  assert.equal(receiveHostBackfill(rotated, begin.token, page([row("leaked", 1)], 1, "epoch-A", 0, 10)), rotated);
});

test("concurrent older pages use their own cut, and a lost oldest page never becomes a fabricated complete history", () => {
  for (const removed of [false, true]) {
    const first = beginHostBackfill(attached([row("tail", 15)]));
    const second = beginHostBackfill(first.state);
    assert.ok(first.token); assert.ok(second.token);
    let oldest = receiveHostBackfill(second.state, second.token, { ...page([row("oldest", 1)], 1, "epoch-A", 9000, 9010), older: "lost" });
    if (removed) oldest = receiveHostChange(oldest, { ...change(2), removals: ["oldest"] });
    const next = receiveHostBackfill(oldest, first.token, page([row("middle", 6)], 1, "epoch-A", 5, 10));
    assert.deepEqual(next.rows.map(value => value.id), removed ? ["middle", "tail"] : ["oldest", "middle", "tail"]);
    assert.equal(next.olderBoundarySeq, 1);
    assert.equal(next.older, "lost"); assert.equal(next.start, 9000); assert.equal(next.phase, "attached");
  }
  const empty = beginHostBackfill(attached([row("A", 10), row("B", 11)]));
  assert.ok(empty.token);
  const removedAnchor = receiveHostChange(empty.state, { ...change(2), removals: ["A"] });
  const complete = receiveHostBackfill(removedAnchor, empty.token, { ...page([], 1, "epoch-A", 9000, 9000), older: "complete" });
  assert.deepEqual(complete.rows.map(value => value.id), ["B"]);
  assert.equal(complete.older, "complete"); assert.equal(complete.start, 9000); assert.equal(complete.olderBoundarySeq, 10);
  let saturated = attached([row("tail", 15)]);
  for (let index = 0; index < 64; index++) saturated = beginHostBackfill(saturated).state;
  const extra = beginHostBackfill(saturated);
  assert.equal(extra.state, saturated); assert.equal(extra.token, null); assert.equal(saturated.phase, "attached");
  const pending = saturated.backfills.values().next().value!;
  assert.equal(receiveHostBackfill(saturated, pending, page([row("history", 0)], 1, "epoch-A", 0, 10)).phase, "attached");
});

test("older read, adjacent forward reads and a forced tail read recover newer eviction without a host mutation", async () => {
  const all = Array.from({ length: 2000 }, (_, index) => row(`row-${index}`, index));
  const cuts: Array<{ epoch: string; revision: number } | null> = [];
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe() { return () => {}; },
    async page(_signal, known) {
      cuts.push(known);
      return known ? { kind: "changes", epoch: "epoch-A", revision: 1, changes: [] }
        : { kind: "page", page: page(all, 1, "epoch-A", 0, 2000) };
    },
    async backfill(_before, epoch, _signal, beforeId) {
      assert.equal(epoch, "epoch-A"); assert.ok(beforeId);
      const end = all.findIndex(value => value.id === beforeId), start = Math.max(0, end - 200);
      return page(all.slice(start, end), 1, epoch, start, end);
    },
    async newer(afterId, epoch) {
      const start = all.findIndex(value => value.id === afterId) + 1, end = Math.min(all.length, start + 200);
      return page(all.slice(start, end), 1, epoch, start, end);
    },
  };
  const reader = new HostTranscriptReader(port);
  await reader.attach();
  await reader.focus("row-1220", "row-1240", false);
  await reader.older();
  assert.ok(reader.snapshot().afterId);
  for (let step = 0; step < 3; step++) {
    const shown = reader.snapshot().rows;
    await reader.focus(shown[Math.max(0, shown.length - 20)].id, shown[shown.length - 1].id, false);
    await reader.newer();
  }
  assert.equal(reader.snapshot().rows[reader.snapshot().rows.length - 1].id, "row-1999");
  assert.equal(reader.snapshot().afterId, null);
  await reader.tail();
  await reader.focus("row-1220", "row-1240", false); await reader.older();
  assert.ok(reader.snapshot().afterId);
  const detached = reader.snapshot();
  await reader.attach();
  assert.deepEqual(cuts[cuts.length - 1], { epoch: detached.epoch, revision: detached.revision },
    "an ordinary reconnect replays the retained window rather than silently returning to the tail");
  assert.equal(reader.snapshot().rows, detached.rows);
  assert.equal(reader.snapshot().afterId, detached.afterId);
  assert.deepEqual(reader.snapshot().focus, detached.focus);
  const shown = reader.snapshot().rows;
  await reader.focus(shown[Math.max(0, shown.length - 20)].id, shown[shown.length - 1].id, true);
  assert.equal(cuts[cuts.length - 1], null, "returning to following explicitly obtains a fresh tail page");
  assert.equal(reader.snapshot().rows[reader.snapshot().rows.length - 1].id, "row-1999");
  reader.close();
});

test("an unavailable newer anchor stops automatic repeats while keeping the position and a fresh tail escape", async () => {
  const all = Array.from({ length: 2000 }, (_, index) => row(`row-${index}`, index));
  let forwardReads = 0;
  const cuts: Array<{ epoch: string; revision: number } | null> = [];
  const reader = new HostTranscriptReader({
    around: unavailableTarget,
    async subscribe() { return () => {}; },
    async page(_signal, known) { cuts.push(known); return { kind: "page", page: page(all) }; },
    async backfill(_before, epoch, _signal, beforeId) {
      const end = all.findIndex(value => value.id === beforeId);
      return page(all.slice(Math.max(0, end - 200), end), 1, epoch);
    },
    async newer() { forwardReads++; throw new HostTranscriptUnavailableError("history_unavailable"); },
  });
  try {
    await reader.attach(); await reader.focus("row-1220", "row-1240", false); await reader.older();
    const picture = reader.snapshot();
    assert.ok(picture.afterId); assert.equal(reader.canReadNewer(), true);
    await reader.newer(); await reader.newer();
    assert.equal(forwardReads, 1); assert.equal(reader.canReadNewer(), false);
    assert.equal(reader.snapshot().rows, picture.rows);
    assert.deepEqual(reader.snapshot().focus, picture.focus);
    assert.equal(reader.snapshot().afterId, picture.afterId);
    await reader.tail();
    assert.equal(cuts[cuts.length - 1], null);
    assert.equal(reader.snapshot().rows[reader.snapshot().rows.length - 1].id, "row-1999");
    assert.equal(reader.snapshot().afterId, null);
  } finally { reader.close(); }
});

test("a valid catchup preserves a detached older window and its exact forward recovery anchor", () => {
  const all = Array.from({ length: 1000 }, (_, index) => row(`row-${index}`, index));
  let state = focusHostList(attached(all), "row-220", "row-240", false);
  const older = beginHostBackfill(state);
  assert.ok(older.token);
  state = receiveHostBackfill(older.state, older.token, page(all.slice(0, 220), 1, "epoch-A", 0, 220));
  assert.ok(state.afterId);
  const waiting = beginHostAttach(state);
  const unchanged = receiveHostCatchup(waiting, waiting.generation, state.epoch!, state.revision, []);
  assert.equal(unchanged.phase, "attached");
  assert.equal(unchanged.rows, state.rows); assert.equal(unchanged.afterId, state.afterId);
  assert.deepEqual(unchanged.focus, state.focus);
  const resumed = beginHostAttach(unchanged);
  const updated = receiveHostCatchup(resumed, resumed.generation, state.epoch!, 2,
    [change(2, [row("row-300", 300, "updated while reconnecting"), row("row-1000", 1000)])]);
  assert.equal(updated.phase, "attached"); assert.equal(updated.revision, 2);
  assert.deepEqual(updated.rows.map(value => value.id), state.rows.map(value => value.id));
  assert.equal(updated.rows[updated.index.get("row-300")!].content, "updated while reconnecting");
  assert.equal(updated.afterId, state.afterId);
  assert.equal(beginHostNewer(updated).token?.afterId, state.afterId);
});

test("unknown epoch data never replaces the picture; signals during an attach coalesce into an authoritative cut", async () => {
  let subscriber: ((event: HostTranscriptChange) => void) | undefined;
  const secondRequested = deferred<void>(), second = deferred<HostTranscriptPage>(), finalPublished = deferred<void>();
  let requests = 0;
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe(changed) { subscriber = changed; return () => { if (subscriber === changed) subscriber = undefined; }; },
    async page() {
      requests++;
      if (requests === 1) return { kind: "page", page: page([row("old", 1)]) };
      if (requests === 2) { secondRequested.resolve(); return { kind: "page", page: await second.promise }; }
      return { kind: "page", page: page([row("new", 1, "authoritative")], 2, "epoch-B") };
    },
    async backfill() { return page([]); }, async newer() { return page([]); },
  };
  const reader = new HostTranscriptReader(port);
  reader.subscribe(() => { if (reader.snapshot().epoch === "epoch-B" && reader.snapshot().phase === "attached") finalPublished.resolve(); });
  await reader.attach();
  const picture = reader.snapshot().rows;
  subscriber?.(change(1, [row("event-must-not-be-adopted", 1)], "epoch-B"));
  await secondRequested.promise;
  assert.equal(reader.snapshot().rows, picture);
  subscriber?.(change(2, [row("event-must-not-be-adopted", 1)], "epoch-B"));
  subscriber?.(change(2, [row("event-must-not-be-adopted", 1)], "epoch-B"));
  second.resolve(page([row("incomplete-cut", 1)], 1, "epoch-B"));
  await finalPublished.promise;
  assert.equal(requests, 3);
  assert.deepEqual(reader.snapshot().rows.map(value => [value.id, value.content]), [["new", "authoritative"]]);
  reader.close();
});

test("appends validate exact UTF16 base/hash, retain immutable order seq, and replay only by enclosing revision", () => {
  const state = attached([row("stream", 7, "A😀")]);
  const append = { id: "stream", seq: 7, field: "content" as const, base_len: 3,
    base_hash: liveRowHashHex(liveRowHash("A😀")), append: "B" };
  const event = { ...change(2), appends: [append] };
  const next = receiveHostChange(state, event);
  assert.deepEqual(next.rows.map(value => [value.seq, value.content]), [[7, "A😀B"]]);
  assert.equal(receiveHostChange(next, event), next);
  const continued = receiveHostChange(next, { ...change(3), appends: [{ ...append, base_len: 4,
    base_hash: liveRowHashHex(liveRowHash("A😀B")), append: "C" }] });
  assert.equal(continued.rows[0].content, "A😀BC"); assert.equal(continued.rows[0].seq, 7);
  for (const bad of [{ ...append, seq: 8 }, { ...append, base_len: 2 }, { ...append, base_hash: "0000000000000000" }]) {
    const failed = receiveHostChange(state, { ...change(2), appends: [bad] });
    assert.equal(failed.phase, "resync"); assert.equal(failed.rows, state.rows);
  }
});

test("an ID cannot move its seq or collide with another row; a stale same-epoch page cannot roll the list back", () => {
  const state = attached([row("one", 1), row("two", 2)], 5);
  assert.equal(receiveHostChange(state, change(6, [row("one", 3)])).phase, "resync");
  assert.equal(receiveHostChange(state, change(6, [row("three", 2)])).phase, "resync");
  const pending = beginHostAttach(state);
  const next = receiveHostPage(pending, pending.generation, page([row("one", 1)], 4));
  assert.equal(next.phase, "resync"); assert.equal(next.rows, state.rows);
});

class FakeHost implements HostTranscriptPort {
  around = unavailableTarget;
  readonly subscribers = new Set<(value: HostTranscriptChange) => void>();
  readonly requested = deferred<void>();
  readonly response = deferred<HostTranscriptPage>();
  pages = 0;
  stops = 0;
  revision = 1;
  readonly rows = new Map([["input", row("input", 1)]]);
  async subscribe(changed: (value: HostTranscriptChange) => void) {
    this.subscribers.add(changed);
    return () => { if (this.subscribers.delete(changed)) this.stops++; };
  }
  async page() {
    assert.ok(this.subscribers.size, "the production reader subscribes before asking for a page");
    this.pages++; this.requested.resolve();
    return { kind: "page" as const, page: this.pages === 1 ? await this.response.promise : page([...this.rows.values()], this.revision) };
  }
  async backfill() { return page([row("history", 0)], this.revision, "epoch-A", 0, 10); }
  async newer() { return page([], this.revision); }
  emit(event: HostTranscriptChange) {
    this.revision = event.revision;
    for (const value of event.upserts) this.rows.set(value.id, value);
    for (const subscriber of [...this.subscribers]) subscriber(event);
  }
}

test("the real reader buffers changes before the page and closes only its own subscription/pages", async () => {
  const host = new FakeHost();
  const first = new HostTranscriptReader(host), second = new HostTranscriptReader(host);
  const commits: string[][] = [];
  first.subscribe(() => { commits.push(first.snapshot().rows.map(value => value.id)); });
  const attaching = first.attach();
  await host.requested.promise;
  host.emit(change(2, [row("answer", 2)]));
  assert.deepEqual(first.snapshot().rows, []);
  host.response.resolve(page([row("input", 1)], 1));
  await attaching;
  assert.deepEqual(first.snapshot().rows.map(value => value.id), ["input", "answer"]);
  assert.deepEqual(commits, [[], ["input", "answer"]]);
  await second.attach();
  await second.older();
  const secondPicture = second.snapshot().rows;
  first.close();
  assert.equal(host.stops, 1); assert.equal(host.subscribers.size, 1);
  assert.equal(second.snapshot().rows, secondPicture);
  host.emit(change(3, [row("tail", 3)]));
  assert.deepEqual(second.snapshot().rows.map(value => value.id), ["history", "input", "answer", "tail"]);
  assert.equal(first.snapshot().phase, "closed"); assert.deepEqual(first.snapshot().rows, []);
  second.close(); assert.equal(host.subscribers.size, 0);
});

test("known epoch/revision catchup applies the complete journal then only newer buffered changes, or demands a full page", () => {
  const old = attached([row("input", 1)]);
  const pending = receiveHostChange(beginHostAttach(old), change(4, [row("tail", 4)]));
  const next = receiveHostCatchup(pending, pending.generation, "epoch-A", 3,
    [change(2, [row("middle", 2)]), change(3, [row("answer", 3)])]);
  assert.deepEqual(next.rows.map(value => value.id), ["input", "middle", "answer", "tail"]);
  assert.equal(next.revision, 4);
  const missing = receiveHostCatchup(pending, pending.generation, "epoch-A", 3, [change(3, [row("answer", 3)])]);
  assert.equal(missing.phase, "resync"); assert.equal(missing.rows, old.rows);
  const foreign = receiveHostCatchup(pending, pending.generation, "epoch-B", 1, []);
  assert.equal(foreign.phase, "resync"); assert.equal(foreign.rows, old.rows);
});

test("off-page appends advance revision without replacing the tail; a missing loaded base still requires attach", () => {
  const state = attached([row("tail", 100)]);
  const outside = { id: "old-tool", seq: 5, field: "content" as const, base_len: 0,
    base_hash: liveRowHashHex(liveRowHash("")), append: "opaque" };
  const next = receiveHostChange(state, { ...change(2), appends: [outside] });
  assert.equal(next.phase, "attached"); assert.equal(next.revision, 2);
  assert.equal(next.rows, state.rows); assert.equal(next.index, state.index); assert.equal(next.versions, state.versions);
  const missing = receiveHostChange(state, { ...change(2), appends: [{ ...outside, id: "missing", seq: 100 }] });
  assert.equal(missing.phase, "resync");
});

test("an older page ahead of the event stream versions its own rows without advancing the stream or undoing them", () => {
  const begin = beginHostBackfill(attached([row("updated", 12, "old")], 10));
  assert.ok(begin.token);
  const streamed = receiveHostChange(begin.state, change(11));
  const ahead = receiveHostBackfill(streamed, begin.token,
    page([row("older", 1), row("updated", 12, "cut12")], 12, "epoch-A", 0, 10));
  assert.equal(ahead.phase, "attached"); assert.equal(ahead.revision, 11);
  const cut = receiveHostChange(ahead, change(12, [row("updated", 12, "event12")]));
  assert.equal(cut.revision, 12); assert.equal(cut.rows[cut.index.get("updated")!].content, "cut12");
  const newer = receiveHostChange(cut, change(13, [row("updated", 12, "event13")]));
  assert.equal(newer.rows[newer.index.get("updated")!].content, "event13");
});

test("plain updates preserve the row index; far history is bounded around the reader and reloads by exact row ID", () => {
  const many = Array.from({ length: 2000 }, (_, index) => row(`row-${index}`, index));
  const state = attached(many);
  assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
  assert.equal(state.olderBoundarySeq, null);
  const first = state.rows[0], last = state.rows[state.rows.length - 1];
  const focused = focusHostList(state, "row-1500", "row-1550", false);
  const updated = receiveHostChange(focused, change(2, [row(last.id, last.seq, "new")]));
  assert.equal(updated.index, focused.index);
  const backfill = beginHostBackfill(updated);
  assert.ok(backfill.token); assert.equal(backfill.token.beforeId, first.id);
  const older = receiveHostBackfill(backfill.state, backfill.token,
    page(many.slice(1100, 1220), 2, "epoch-A", 1100, 1220));
  assert.ok(older.rows.length <= HOST_LOADED_ROW_LIMIT);
  assert.equal(resolveHostRowTarget(older, { epoch: "epoch-A", id: "row-0" }), "host-required");
  assert.equal(older.rows[0].id, "row-1100", "older page cuts only the far bottom, keeping newly loaded older rows");
  assert.equal(older.olderBoundarySeq, 1100);
  assert.equal(older.beforeId, null);
  assert.ok(older.afterId);
  const forward = beginHostNewer(older);
  assert.ok(forward.token);
  const after = many.findIndex(value => value.id === forward.token!.afterId) + 1;
  const newer = receiveHostNewer(forward.state, forward.token,
    { ...page(many.slice(after, after + 10), 2, "epoch-A", 9000, 9010), older: "complete" });
  assert.equal(newer.start, older.start); assert.equal(newer.older, "available");
  assert.equal(newer.olderBoundarySeq, null); assert.ok(newer.beforeId);
  assert.equal(newer.rows[0].id, newer.beforeId);
  const backAgain = beginHostBackfill(newer);
  assert.ok(backAgain.token); assert.equal(backAgain.token.beforeId, newer.rows[0].id);
  const end = many.findIndex(value => value.id === backAgain.token!.beforeId);
  const recovered = receiveHostBackfill(backAgain.state, backAgain.token,
    page(many.slice(1100, end), 2, "epoch-A", 4000, 4160));
  assert.equal(recovered.rows[0].id, "row-1100");
  assert.equal(recovered.start, 4000); assert.equal(recovered.olderBoundarySeq, 1100);
  assert.equal(recovered.older, "available");
  assert.equal(new Set(recovered.rows.map(value => value.id)).size, recovered.rows.length);
});

test("a buffered gap starts replacement pages and stops after three failed replacements with retry possible", async () => {
  let subscriber: ((event: HostTranscriptChange) => void) | undefined;
  let requests = 0;
  let fail = true;
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe(changed) { subscriber = changed; return () => { if (subscriber === changed) subscriber = undefined; }; },
    async page() {
      requests++;
      if (fail) subscriber?.(change(4, [row("not-proven", 4)]));
      return { kind: "page", page: page([row("input", 1)], 2) };
    },
    async backfill() { return page([], 2); },
    async newer() { return page([], 2); },
  };
  const reader = new HostTranscriptReader(port);
  await reader.attach();
  assert.equal(requests, 4); assert.equal(reader.snapshot().phase, "failed");
  assert.deepEqual(reader.snapshot().rows, []); assert.equal(subscriber, undefined);
  fail = false;
  await reader.attach();
  assert.equal(reader.snapshot().phase, "attached");
  assert.deepEqual(reader.snapshot().rows.map(value => value.id), ["input"]);
  reader.close();
});

test("a reader gap automatically starts a full attach and a closed reader rejects a late page", async () => {
  const host = new FakeHost(), reader = new HostTranscriptReader(host);
  const attaching = reader.attach(); await host.requested.promise;
  host.response.resolve(page([row("input", 1)])); await attaching;
  host.emit(change(3, [row("gap", 4)]));
  assert.equal(reader.snapshot().phase, "attaching");
  reader.close();
  await Promise.resolve();
  assert.equal(reader.snapshot().phase, "closed"); assert.equal(host.subscribers.size, 0);
  assert.equal(closeHostList(reader.snapshot()).rows.length, 0);
});

test("an exact-ID host jump replaces the loaded slice without undoing newer rows, removals or an ahead-of-stream cut", async () => {
  const delayedOlder = deferred<HostTranscriptPage>();
  let subscriber!: (event: HostTranscriptChange) => void;
  let resolveTarget = deferred<HostTranscriptPage>();
  const targets: { id: string; epoch: string }[] = [];
  const port: HostTranscriptPort = {
    async subscribe(changed) { subscriber = changed; return () => {}; },
    async page() { return { kind: "page", page: page([row("updated", 49), row("tail", 100)]) }; },
    async backfill() { return delayedOlder.promise; }, async newer() { return page([]); },
    async around(id, epoch) { targets.push({ id, epoch }); return { kind: "page", page: await resolveTarget.promise }; },
  };
  const reader = new HostTranscriptReader(port);
  try {
    await reader.attach();
    const locating = reader.locate({ epoch: "epoch-A", id: "target" });
    const oldRangeRead = reader.older();
    subscriber(change(2, [row("updated", 49, "newer"), row("live-new", 51)]));
    subscriber({ ...change(3), removals: ["removed"] });
    resolveTarget.resolve(page([row("updated", 49, "old"), row("target", 50), row("removed", 52)], 1, "epoch-A", 45, 55));
    assert.equal(await locating, "found");
    assert.deepEqual(reader.snapshot().rows.map(value => [value.id, value.content]), [["updated", "newer"], ["target", "opaque"], ["live-new", "opaque"]]);
    assert.equal(reader.snapshot().afterId, "live-new");
    assert.equal(reader.snapshot().revision, 3);
    delayedOlder.resolve(page([row("old-range", 1)], 3)); await oldRangeRead;
    assert.equal(reader.snapshot().index.has("old-range"), false, "a read of the abandoned range cannot extend the adopted jump slice");
    resolveTarget = deferred<HostTranscriptPage>();
    const ahead = reader.locate({ epoch: "epoch-A", id: "ahead" });
    resolveTarget.resolve(page([row("ahead", 60, "cut5"), row("edge", 70)], 5, "epoch-A", 55, 75));
    assert.equal(await ahead, "found"); assert.equal(reader.snapshot().revision, 3);
    subscriber(change(4, [row("ahead", 60, "event4"), row("already-removed", 65)]));
    assert.equal(reader.snapshot().index.has("already-removed"), false);
    subscriber({ ...change(5, [row("ahead", 60, "event5")]), removals: ["already-removed"] });
    assert.equal(reader.snapshot().rows[0].content, "cut5");
    subscriber(change(6, [row("ahead", 60, "event6")]));
    assert.equal(reader.snapshot().rows[0].content, "event6");
    assert.deepEqual(targets, [{ id: "target", epoch: "epoch-A" }, { id: "ahead", epoch: "epoch-A" }]);
  } finally { reader.close(); }
});

test("an ahead older cut protects authoritative absence up to the exact adjacent anchor's open edge", () => {
  const begin = beginHostBackfill(attached([row("anchor", 100)], 10));
  assert.ok(begin.token);
  const streamed = receiveHostChange(begin.state, change(11));
  const ahead = receiveHostBackfill(streamed, begin.token, page([row("older", 80)], 13, "epoch-A", 0, 5));
  const delayed = receiveHostChange(ahead, change(12, [row("gone-before-cut", 90), row("anchor", 100, "event12")]));
  assert.deepEqual(delayed.rows.map(value => [value.id, value.content]), [["older", "opaque"], ["anchor", "event12"]]);
  assert.equal(delayed.revision, 12);
  assert.ok(delayed.pageCuts.length > 0);
  const caughtUp = receiveHostChange(delayed, { ...change(13), removals: ["gone-before-cut"] });
  assert.equal(caughtUp.pageCuts.length, 0);
  assert.equal(caughtUp.index.has("gone-before-cut"), false);
});

test("an older empty forward answer cannot hide newer rows observed while that read was pending", () => {
  const initial = focusHostList(attached([row("anchor", 100)]), "anchor", "anchor", false);
  const firstTail = receiveHostChange(initial, change(2, [row("tail-200", 200)]));
  const pending = beginHostNewer(firstTail);
  assert.ok(pending.token);
  const newer = receiveHostChange(pending.state, change(3, [row("tail-300", 300)]));
  const staleEmpty = receiveHostNewer(newer, pending.token, page([], 2));
  assert.equal(staleEmpty.afterId, "anchor");
  const fresh = beginHostNewer(staleEmpty);
  assert.ok(fresh.token);
  const recovered = receiveHostNewer(fresh.state, fresh.token, page([row("tail-200", 200), row("tail-300", 300)], 3));
  assert.equal(recovered.afterId, null);
  assert.deepEqual(recovered.rows.map(row => row.id), ["anchor", "tail-200", "tail-300"]);
  const bounded = beginHostNewer(firstTail);
  assert.ok(bounded.token);
  const ahead = receiveHostNewer(bounded.state, bounded.token, page([row("later", 400)], 4));
  assert.equal(ahead.afterId, "later", "a bounded adjacent page with a newly known maximum does not prove it is the tail");
  assert.equal(ahead.latestRevision, 4);
  const beforeWithdrawal = focusHostList(attached([row("A", 0), row("B", 1), row("C", 2)]), "A", "B", false);
  const withdrawn = receiveHostChange(beforeWithdrawal, { ...change(2), removals: ["C"] });
  const continued = receiveHostChange(withdrawn, change(3, [row("B", 1, "continued")]));
  assert.equal(continued.afterId, "B");
  const tailProof = beginHostNewer(continued);
  assert.ok(tailProof.token);
  const proved = receiveHostNewer(tailProof.state, tailProof.token, page([], 3));
  assert.equal(proved.afterId, null); assert.equal(proved.latestSeq, 1);
  const nextPiece = receiveHostChange(proved, change(4, [row("B", 1, "next piece")]));
  assert.equal(nextPiece.afterId, null, "a withdrawn maximum cannot recreate phantom newer work on the next assistant piece");
  assert.deepEqual(nextPiece.rows.map(row => row.id), ["A", "B"]);
});

test("a delayed jump of a previous epoch never resolves to the same ID or sequence in the replacement visit", async () => {
  let subscriber!: (event: HostTranscriptChange) => void, starts = 0;
  const target = deferred<HostTranscriptPage>(), replaced = deferred<void>();
  const port: HostTranscriptPort = {
    async subscribe(changed) { subscriber = changed; return () => {}; },
    async page() { return { kind: "page", page: ++starts === 1 ? page([row("old-tail", 2)]) : page([row("target", 1)], 1, "epoch-B") }; },
    async backfill() { return page([]); }, async newer() { return page([]); },
    async around() { return { kind: "page", page: await target.promise }; },
  };
  const reader = new HostTranscriptReader(port);
  reader.subscribe(() => { if (reader.snapshot().epoch === "epoch-B" && reader.snapshot().phase === "attached") replaced.resolve(); });
  try {
    await reader.attach();
    const locating = reader.locate({ epoch: "epoch-A", id: "target" });
    subscriber(change(1, [], "epoch-B")); await replaced.promise;
    target.resolve(page([row("target", 1)]));
    assert.equal(await locating, "epoch_changed");
    assert.equal(await reader.locate({ epoch: "epoch-A", id: "target" }), "epoch_changed");
    assert.equal(reader.snapshot().epoch, "epoch-B");
  } finally { reader.close(); }
});

test("a remounted reader cannot accept an unsolicited catchup without an advertised cut", async () => {
  let unsolicited = true;
  const cuts: ({ epoch: string; revision: number } | null)[] = [];
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe() { return () => {}; },
    async page(_signal, known) {
      cuts.push(known);
      return unsolicited ? { kind: "changes", epoch: "epoch-A", revision: 2, changes: [] }
        : { kind: "page", page: page([row("current", 3)], 3) };
    },
    async backfill() { return page([]); }, async newer() { return page([]); },
  };
  const reader = new HostTranscriptReader(port, attached([row("kept", 1)], 2));
  try {
    await reader.attach();
    assert.equal(reader.snapshot().phase, "failed");
    assert.deepEqual(reader.snapshot().rows.map(row => row.id), ["kept"]);
    assert.deepEqual(cuts, [null, null, null, null]);
    unsolicited = false; await reader.attach();
    assert.deepEqual(reader.snapshot().rows.map(row => row.id), ["current"]);
  } finally { reader.close(); }
});

test("an explicitly trusted resume advertises its retained authoritative cut", async () => {
  const picture = attached([row("kept", 1)], 2);
  const port: HostTranscriptPort = {
    around: unavailableTarget,
    async subscribe() { return () => {}; },
    async page(_signal, known) {
      assert.deepEqual(known, { epoch: "epoch-A", revision: 2 });
      return { kind: "changes", epoch: "epoch-A", revision: 2, changes: [] };
    },
    async backfill() { return page([]); }, async newer() { return page([]); },
  };
  const reader = new HostTranscriptReader(port, picture, { trustedResume: true });
  try {
    await reader.attach();
    assert.equal(reader.snapshot().phase, "attached");
    assert.deepEqual(reader.snapshot().rows.map(value => value.id), ["kept"]);
  } finally { reader.close(); }
});

for (const direction of ["older", "newer", "around"] as const) for (const mutation of ["upsert", "append"] as const)
for (const empty of direction === "newer" && mutation === "append" ? [false, true] : [false]) {
  test(`${direction} ${empty ? "empty " : ""}page rereads once when an off-window ${mutation} overtakes its cut`, async () => {
    const first = deferred<HostTranscriptPage>(), requested = deferred<void>();
    let changed!: (change: HostTranscriptChange) => void, reads = 0, starts = 0;
    const seq = direction === "newer" ? 20 : 0;
    const old = { ...row("tool", seq, "running"), type: "tool", toolResult: "running" };
    const fresh = mutation === "upsert" ? { ...old, toolResult: "finished" } : { ...old, content: "running done" };
    const readPage = async () => {
      reads++;
      if (reads === 1) { requested.resolve(); return first.promise; }
      return page([fresh], 12, "epoch-A", 0, 1);
    };
    const port: HostTranscriptPort = {
      async subscribe(next) { changed = next; return () => {}; },
      async page() { starts++; return { kind: "page", page: page([row("anchor", 10)], 10) }; },
      backfill: readPage, newer: readPage,
      async around() { return { kind: "page", page: await readPage() }; },
    };
    const reader = new HostTranscriptReader(port);
    const seen: (readonly HostTranscriptRow[])[] = [];
    reader.subscribe(() => seen.push(reader.snapshot().rows));
    await reader.attach();
    await reader.focus("anchor", "anchor", false);
    changed(change(11, direction === "newer" ? [row("beyond", 30)] : []));
    const reading = direction === "older" ? reader.older() : direction === "newer" ? reader.newer()
      : reader.locate({ epoch: "epoch-A", id: "tool" });
    await requested.promise;
    changed(mutation === "upsert" ? change(12, [fresh]) : { ...change(12), appends: [{ id: old.id, seq,
      field: "content", base_len: old.content!.length, base_hash: liveRowHashHex(liveRowHash(old.content!)), append: " done" }] });
    first.resolve(page(empty ? [] : [old], 11, "epoch-A", 0, 1));
    await reading;
    assert.equal(reads, 2, "only the same page is read again once");
    assert.equal(starts, 1, "page recovery must not replace the transcript");
    assert.deepEqual(reader.snapshot().rows.find(value => value.id === "tool"), fresh);
    assert.equal(seen.some(rows => rows.some(value => value.id === "tool" && value.content === old.content && value.toolResult === old.toolResult)), false,
      "no stale running tool is ever painted");
    assert.equal(reader.snapshot().skippedChanges.size, 0);
    reader.close();
  });
}

test("off-window page protection is bounded and a newer page needs no reread", () => {
  const begin = beginHostBackfill(attached([row("anchor", 5000)], 10));
  assert.ok(begin.token);
  let state = receiveHostChange(begin.state, change(11, Array.from({ length: 1100 }, (_, index) => row(`outside-${index}`, index))));
  assert.equal(state.skippedChanges.size, 1024);
  assert.equal(state.skippedOverflow, 11);
  assert.equal(receiveHostBackfill(state, begin.token, page([row("outside-1099", 1099)], 10)), state,
    "overflow cannot admit a stale page even when its ID was not retained");
  state = receiveHostBackfill(state, begin.token, page([row("outside-1099", 1099, "current")], 12));
  assert.equal(state.rows[0].content, "current");
  assert.equal(state.skippedChanges.size, 0);
  assert.equal(state.skippedOverflow, -1);
});

test("a page still behind after its single reread leaves the current picture and can be requested again", async () => {
  let changed!: (change: HostTranscriptChange) => void, reads = 0;
  const requested = deferred<void>(), first = deferred<HostTranscriptPage>();
  const port: HostTranscriptPort = {
    async subscribe(next) { changed = next; return () => {}; },
    async page() { return { kind: "page", page: page([row("anchor", 10)], 10) }; },
    async backfill() { reads++; if (reads === 1) { requested.resolve(); return first.promise; } return page([row("tool", 0)], 10); },
    async newer() { return page([]); }, around: unavailableTarget,
  };
  const reader = new HostTranscriptReader(port);
  await reader.attach();
  const reading = reader.older();
  await requested.promise;
  changed(change(11, [row("tool", 0, "finished")]));
  first.resolve(page([row("tool", 0)], 10));
  await reading;
  assert.equal(reads, 2);
  assert.deepEqual(reader.snapshot().rows.map(value => value.id), ["anchor"]);
  assert.equal(reader.snapshot().phase, "attached");
  assert.equal(reader.snapshot().backfills.size, 0);
  assert.equal(reader.snapshot().older, "available");
  reader.close();
});

test("an Around read cannot restore a live completion evicted during its flight", async () => {
  const all = Array.from({ length: 900 }, (_, index) => ({ ...row(`row-${index}`, index * 10), type: "tool", toolResult: "running" }));
  const first = deferred<HostTranscriptPage>(), requested = deferred<void>();
  let changed!: (change: HostTranscriptChange) => void, reads = 0, starts = 0;
  const finished = { ...all[779], toolResult: "finished" };
  const port: HostTranscriptPort = {
    async subscribe(next) { changed = next; return () => {}; },
    async page() { starts++; return { kind: "page", page: page(all.slice(0, 780), 10, "epoch-A", 0, 780) }; },
    async backfill() { return page([]); }, async newer() { return page([]); },
    async around() {
      reads++;
      if (reads === 1) { requested.resolve(); return { kind: "page", page: await first.promise }; }
      return { kind: "page", page: page(all.slice(700).map(value => value.id === finished.id ? finished : value), 12, "epoch-A", 700, 900) };
    },
  };
  const reader = new HostTranscriptReader(port), stale: boolean[] = [];
  await reader.attach(); await reader.focus("row-100", "row-100", false);
  const locating = reader.locate({ epoch: "epoch-A", id: "row-850" });
  await requested.promise;
  changed(change(11, [finished]));
  changed(change(12, [row("interior", 3505)]));
  assert.equal(reader.snapshot().index.has(finished.id), false, "retention evicts the previously loaded completed row");
  reader.subscribe(() => stale.push(reader.snapshot().rows.some(value => value.id === finished.id && value.toolResult === "running")));
  first.resolve(page(all.slice(700), 10, "epoch-A", 700, 900));
  assert.equal(await locating, "found");
  assert.equal(reads, 2); assert.equal(starts, 1);
  assert.equal(reader.snapshot().rows.find(value => value.id === finished.id)?.toolResult, "finished");
  assert.equal(stale.some(Boolean), false);
  reader.close();
});

for (const beforeResponse of [false, true]) test(`an unbound pending cut cannot lose the kept authority signalled ${beforeResponse ? "before" : "after"} its response`, async () => {
  const kept = attached([row("kept", 1)], 10);
  const restored = deferred<void>(), requested = deferred<void>(), pending = deferred<HostTranscriptPage>();
  let changed!: (change: HostTranscriptChange) => void, starts = 0;
  const port: HostTranscriptPort = {
    async subscribe(next) { changed = next; return () => {}; },
    async page() {
      starts++;
      if (starts === 1) { requested.resolve(); return { kind: "page", pending: true, page: await pending.promise }; }
      return { kind: "page", page: page([row("restored", 1)], 11) };
    },
    async backfill() { return page([]); }, async newer() { return page([]); }, around: unavailableTarget,
  };
  const reader = new HostTranscriptReader(port, kept, { trustedResume: true });
  reader.subscribe(() => { if (reader.snapshot().phase === "attached") restored.resolve(); });
  const attaching = reader.attach();
  await requested.promise;
  assert.equal(reader.snapshot().rows, kept.rows, "waiting for binding retains the reading picture");
  if (beforeResponse) changed(change(11));
  pending.resolve({ ...page([], 0, "private-unbound", 0, 0), older: "complete" });
  await attaching;
  if (!beforeResponse) {
    assert.equal(reader.snapshot().phase, "pending");
    assert.equal(reader.snapshot().rows, kept.rows);
    changed(change(11));
  }
  await restored.promise;
  assert.equal(starts, 2, "the restored binding requests one authoritative page without another wake");
  assert.deepEqual(reader.snapshot().rows.map(value => value.id), ["restored"]);
  reader.close();
});

test("a wide reading focus spanning >= READING_ROWS still replaces an older focus and keeps the tail when an older page arrives", () => {
  const all = Array.from({ length: 2000 }, (_, index) => row(`row-${index}`, index));
  let state = attached(all);
  assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
  state = focusHostList(state, state.rows[0].id, state.rows[0].id, false);
  state = focusHostList(state, "row-1640", "row-1999", false);
  const backfill = beginHostBackfill(state);
  assert.ok(backfill.token);
  const next = receiveHostBackfill(
    backfill.state,
    backfill.token,
    page(all.slice(1020, 1220), 1, "epoch-A", 1020, 1220),
  );
  assert.equal(next.index.has("row-1640"), true, "wide reading focus must stay loaded after an older page arrives");
  assert.equal(next.index.has("row-1999"), true, "wide reading focus must not drop the tail where the reader is");
  assert.equal(next.afterId, null, "retention must not evict newer rows behind the reader's tail");
});

test("a reading focus with an unloaded endpoint (e.g. optimistic tail row) still replaces an older focus and keeps the tail", () => {
  const all = Array.from({ length: 2000 }, (_, index) => row(`row-${index}`, index));
  for (const [first, last] of [["row-1920", "optimistic-tail"], ["unloaded-head", "row-1999"]] as const) {
    let state = attached(all);
    assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
    state = focusHostList(state, state.rows[0].id, state.rows[0].id, false);
    state = focusHostList(state, first, last, false);
    const backfill = beginHostBackfill(state);
    assert.ok(backfill.token);
    const next = receiveHostBackfill(
      backfill.state,
      backfill.token,
      page(all.slice(1020, 1220), 1, "epoch-A", 1020, 1220),
    );
    assert.equal(next.index.has("row-1999"), true, `focus (${first}, ${last}) must keep the tail when an older page arrives`);
    assert.equal(next.afterId, null, `focus (${first}, ${last}) must not evict the tail behind afterId`);
  }
});

test("repeating an unchanged focus returns the exact same state without republishing", () => {
  const all = Array.from({ length: 1000 }, (_, index) => row(`row-${index}`, index));
  const base = attached(all);
  const first = focusHostList(base, "row-900", "row-999", false, { keepFirst: "row-500", keepLast: "row-999" });
  const repeat = focusHostList(first, "row-900", "row-999", false, { keepFirst: "row-500", keepLast: "row-999" });
  assert.equal(repeat, first);
});

test("reading up page by page across 3000 rows and back down never drops the row in view", () => {
  const total = 3000;
  const all = Array.from({ length: total }, (_, index) => row(`row-${index}`, index));
  let state = attached(all);
  assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
  assert.equal(state.rows[state.rows.length - 1].id, "row-2999");

  let viewIndex = total - 20;
  while (state.older === "available") {
    const viewFirst = `row-${Math.max(state.rows[0].seq, viewIndex - 15)}`;
    const viewLast = `row-${Math.min(state.rows[state.rows.length - 1].seq, viewIndex + 15)}`;
    state = focusHostList(state, viewFirst, viewLast, false);
    assert.equal(state.index.has(`row-${viewIndex}`), true, `row-${viewIndex} must stay loaded on focus up`);
    const backfill = beginHostBackfill(state);
    assert.ok(backfill.token);
    const beforePos = all.findIndex((item) => item.id === backfill.token!.beforeId);
    const pageStart = Math.max(0, beforePos - 200);
    state = receiveHostBackfill(
      backfill.state,
      backfill.token,
      { ...page(all.slice(pageStart, beforePos), 1, "epoch-A", pageStart, beforePos), older: pageStart === 0 ? "complete" : "available" },
    );
    assert.equal(state.index.has(`row-${viewIndex}`), true, `row-${viewIndex} must stay loaded when older page [${pageStart}..${beforePos}) arrives`);
    assert.equal(state.rows[0].id, `row-${pageStart}`, "older page must never be evicted at the top edge");
    viewIndex = Math.max(0, viewIndex - 200);
  }
  assert.equal(state.rows[0].id, "row-0");
  assert.ok(state.afterId);

  viewIndex = 20;
  while (state.afterId != null) {
    const viewFirst = `row-${Math.max(state.rows[0].seq, viewIndex - 15)}`;
    const viewLast = `row-${Math.min(state.rows[state.rows.length - 1].seq, viewIndex + 15)}`;
    state = focusHostList(state, viewFirst, viewLast, false);
    assert.equal(state.index.has(`row-${viewIndex}`), true, `row-${viewIndex} must stay loaded on focus down`);
    const forward = beginHostNewer(state);
    assert.ok(forward.token);
    const afterPos = all.findIndex((item) => item.id === forward.token!.afterId) + 1;
    const pageEnd = Math.min(total, afterPos + 200);
    state = receiveHostNewer(
      forward.state,
      forward.token,
      page(all.slice(afterPos, pageEnd), 1, "epoch-A", afterPos, pageEnd),
    );
    assert.equal(state.index.has(`row-${viewIndex}`), true, `row-${viewIndex} must stay loaded when newer page [${afterPos}..${pageEnd}) arrives`);
    assert.equal(state.rows[state.rows.length - 1].id, `row-${pageEnd - 1}`, "newer page must never be evicted at the bottom edge");
    viewIndex = Math.min(total - 1, viewIndex + 200);
  }
  assert.equal(state.rows[state.rows.length - 1].id, "row-2999");
  assert.equal(state.afterId, null);
});

test("a 105-call folded run at the top edge stays loaded with its visible margin across older pages without a load-cut loop", () => {
  const all = Array.from({ length: 1400 }, (_, index) => row(`row-${index}`, index));
  let state = attached(all);
  // Rows 620..829 (210 source rows) form a 105-call folded run at the top edge; reader is at 1050..1090 (430 source rows below row-620).
  state = focusHostList(state, "row-1050", "row-1090", false, { keepFirst: "row-620", keepLast: "row-1200" });
  const backfill = beginHostBackfill(state);
  assert.ok(backfill.token);
  assert.equal(backfill.token.beforeId, "row-620");
  state = receiveHostBackfill(
    backfill.state,
    backfill.token,
    page(all.slice(420, 620), 1, "epoch-A", 420, 620),
  );
  // Older page cuts only the far bottom; row-420..row-619 and the 105-call run (620..829) plus the reader (1050..1090) all remain loaded.
  assert.equal(state.rows[0].id, "row-420");
  assert.equal(state.index.has("row-620"), true);
  assert.equal(state.index.has("row-829"), true);
  assert.equal(state.index.has("row-1050"), true);
  assert.equal(state.index.has("row-1090"), true);
  // Re-focusing with visible margin reaching into the newly loaded page never cuts the newly loaded rows back off.
  state = focusHostList(state, "row-1050", "row-1090", false, { keepFirst: "row-420", keepLast: "row-1200" });
  assert.equal(state.rows[0].id, "row-420");
  assert.equal(state.index.has("row-1090"), true);
});

test("detached reader in the middle at the limit keeps its first loaded row across 50 live upserts while the bottom has rows to give", () => {
  const all = Array.from({ length: HOST_LOADED_ROW_LIMIT }, (_, index) => row(`row-${index}`, index * 100));
  let state = focusHostList(attached(all), "row-350", "row-390", false, { keepFirst: "row-250", keepLast: "row-450" });
  assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
  const firstId = state.rows[0].id;
  for (let step = 1; step <= 50; step++) {
    state = receiveHostChange(state, change(1 + step, [row(`live-${step}`, 36_000 + step)]));
    assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT, `step ${step}: list stays bounded at limit`);
    assert.equal(state.rows[0].id, firstId, `step ${step}: first loaded row stays unchanged while bottom has surplus`);
    for (const kept of ["row-250", "row-350", "row-390", "row-450", `live-${step}`]) {
      assert.equal(state.index.has(kept), true, `step ${step}: keep-range row ${kept} stays loaded`);
    }
  }
  assert.ok(state.afterId, "surplus rows were trimmed from the far bottom");
  assert.equal(state.beforeId, null, "no rows were trimmed from the top while the bottom had rows to give");
});

for (const cause of ["live-gap", "read-resync", "page-resync"] as const) {
  test(`same-epoch detached resync (${cause}) recovers around the focus anchor and keeps focus rows in every published state`, async () => {
    const all = Array.from({ length: 3000 }, (_, index) => row(`row-${index}`, index));
    let subscriber!: (event: HostTranscriptChange) => void;
    let pageCalls = 0;
    let aroundCalls = 0;
    const recovered = deferred<void>();
    const port: HostTranscriptPort = {
      async subscribe(changed) { subscriber = changed; return () => {}; },
      async page(_signal, known) {
        pageCalls++;
        if (pageCalls === 1) {
          return { kind: "page", page: page(all.slice(260, 1040), 100, "epoch-A", 260, 1040) };
        }
        if (cause === "read-resync" && known != null) {
          return { kind: "changes", epoch: "epoch-A", revision: 102, changes: [change(102, [row("row-3000", 3000)])] };
        }
        return { kind: "page", page: page(all.slice(2220, 3000), 102, "epoch-A", 2220, 3000) };
      },
      async backfill() {
        return page(all.slice(60, 260), 99, "epoch-A", 60, 260);
      },
      async newer() { return page([], 102); },
      async around(id, epoch) {
        aroundCalls++;
        assert.equal(id, "row-500");
        assert.equal(epoch, "epoch-A");
        return { kind: "page", page: page(all.slice(400, 620), 102, "epoch-A", 400, 620) };
      },
    };
    const reader = new HostTranscriptReader(port);
    try {
      await reader.attach();
      await reader.focus("row-500", "row-519", false);
      const published: Array<{ phase: string; ids: ReadonlySet<string> }> = [];
      reader.subscribe(() => {
        const snap = reader.snapshot();
        published.push({ phase: snap.phase, ids: new Set(snap.rows.map((value) => value.id)) });
        if (snap.phase === "attached" && snap.revision === 102) recovered.resolve();
      });
      if (cause === "live-gap") subscriber(change(102, [row("row-3000", 3000)]));
      else if (cause === "read-resync") void reader.attach();
      else void reader.older();
      await recovered.promise;
      assert.equal(aroundCalls, 1, `${cause}: recovers with one targeted around read`);
      assert.ok(published.length > 0);
      for (const snap of published) {
        for (let i = 500; i <= 519; i++) {
          assert.equal(snap.ids.has(`row-${i}`), true, `${cause} (phase=${snap.phase}): row-${i} must never disappear`);
        }
      }
      assert.equal(reader.snapshot().phase, "attached");
      assert.equal(reader.snapshot().revision, 102);
      assert.equal(reader.snapshot().afterId, "row-619");
      assert.equal(reader.snapshot().older, "available");
    } finally {
      reader.close();
    }
  });
}

for (const fallback of ["not_found", "new_epoch"] as const) {
  test(`detached resync falls back to the tail when the anchor is really gone (${fallback})`, async () => {
    const all = Array.from({ length: 3000 }, (_, index) => row(`row-${index}`, index));
    let subscriber!: (event: HostTranscriptChange) => void;
    let pageCalls = 0;
    const recovered = deferred<void>();
    const targetEpoch = fallback === "new_epoch" ? "epoch-B" : "epoch-A";
    const port: HostTranscriptPort = {
      async subscribe(changed) { subscriber = changed; return () => {}; },
      async page() {
        pageCalls++;
        if (pageCalls === 1) return { kind: "page", page: page(all.slice(260, 1040), 100, "epoch-A", 260, 1040) };
        return { kind: "page", page: page(all.slice(2220, 3000), 102, targetEpoch, 2220, 3000) };
      },
      async backfill() { return page([], 102); },
      async newer() { return page([], 102); },
      async around() { return { kind: "unavailable", reason: "not_found" }; },
    };
    const reader = new HostTranscriptReader(port);
    try {
      await reader.attach();
      await reader.focus("row-500", "row-519", false);
      reader.subscribe(() => {
        const snap = reader.snapshot();
        if (snap.phase === "attached" && snap.revision === 102) recovered.resolve();
      });
      subscriber(change(102, [row("row-3000", 3000)]));
      await recovered.promise;
      assert.equal(reader.snapshot().epoch, targetEpoch);
      assert.equal(reader.snapshot().rows[reader.snapshot().rows.length - 1].id, "row-2999");
      assert.equal(reader.snapshot().afterId, null);
    } finally {
      reader.close();
    }
  });
}

test("ceiling keeps visible focus rows on every page, trimming margin and far page edge first", () => {
  // 0..2349 folded tool run, 2350..2399 fifty ordinary messages; reader sees 2375..2389.
  const all: HostTranscriptRow[] = Array.from({ length: 2400 }, (_, index) => ({
    ...row(`row-${index}`, index),
    type: index < 2350 ? (index % 2 === 0 ? "tool_call" : "tool_result") : "assistant",
  }));
  let state = attached(all.slice(1620, 2400));
  assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
  state = focusHostList(state, "row-2375", "row-2389", false, { keepFirst: "row-1620", keepLast: "row-2399" });

  let cursor = 1620;
  for (let step = 0; step < 7; step++) {
    const backfill = beginHostBackfill(state);
    assert.ok(backfill.token);
    const nextStart = cursor - 200;
    state = receiveHostBackfill(backfill.state, backfill.token, page(all.slice(nextStart, cursor), 1, "epoch-A", nextStart, cursor));
    cursor = nextStart;
    for (let id = 2375; id <= 2389; id++) {
      assert.ok(state.index.has(`row-${id}`), `page ${step + 1}: visible row-${id} must never be dropped`);
    }
  }
  assert.equal(state.rows.length, HOST_MAX_LOADED_ROWS);
  assert.equal(state.rows[0].id, "row-390");
  assert.equal(state.rows[state.rows.length - 1].id, "row-2389");
  assert.equal(state.afterId, "row-2389");

  // Focus wider than HOST_MAX_LOADED_ROWS with ordinary cards at BOTH ends (A at 0, 1998-row folded run, B at end):
  // live growth inside the run (span 2001) keeps BOTH A and B on both "focus"/"bottom" and "top" sides,
  // and normal trimming resumes as soon as focus narrows.
  const wideRows: HostTranscriptRow[] = [
    row("card-A", 0),
    ...Array.from({ length: 1998 }, (_, i) => ({
      ...row(`mid-${i}`, (i + 1) * 2),
      type: i % 2 === 0 ? "tool_call" : "tool_result",
    })),
    row("card-B", 4000),
  ];
  let wide = attached(wideRows.slice(wideRows.length - HOST_LOADED_ROW_LIMIT));
  wide = focusHostList(wide, wide.rows[0].id, "card-B", false);
  let wideCursor = wideRows.length - HOST_LOADED_ROW_LIMIT;
  while (wideCursor > 0) {
    const nextStart = Math.max(0, wideCursor - 200);
    const backfill = beginHostBackfill(wide);
    assert.ok(backfill.token);
    wide = receiveHostBackfill(backfill.state, backfill.token, page(wideRows.slice(nextStart, wideCursor), 1, "epoch-A", nextStart, wideCursor));
    wideCursor = nextStart;
    wide = focusHostList(wide, wide.rows[0].id, "card-B", false);
  }
  assert.equal(wide.rows.length, HOST_MAX_LOADED_ROWS);
  assert.equal(wide.rows[0].id, "card-A");
  assert.equal(wide.rows[wide.rows.length - 1].id, "card-B");

  // Live row arrives inside the middle run -> focus span is now 2001 > 2000: neither card-A nor card-B may be cut.
  const liveInside: HostTranscriptRow = { ...row("mid-live", 3999), type: "tool_result" };
  wide = receiveHostChange(wide, change(2, [liveInside]));
  assert.equal(wide.rows.length, HOST_MAX_LOADED_ROWS + 1);
  assert.ok(wide.index.has("card-A"), "focus side must keep ordinary card-A at the top");
  assert.ok(wide.index.has("card-B"), "focus side must keep ordinary card-B at the bottom");

  // Newer page ("top" side) while focus spans 2001 likewise keeps both card-A and card-B and drops only rows outside focus.
  let wideTop: typeof wide = { ...wide, afterId: "card-B", latestSeq: 5000 };
  const topNewer = beginHostNewer(wideTop);
  assert.ok(topNewer.token);
  wideTop = receiveHostNewer(topNewer.state, topNewer.token, page([row("after-1", 4001), row("after-2", 4002)], 2, "epoch-A", 2001, 2003));
  assert.equal(wideTop.rows.length, HOST_MAX_LOADED_ROWS + 1);
  assert.ok(wideTop.index.has("card-A"), "top side must keep ordinary card-A");
  assert.ok(wideTop.index.has("card-B"), "top side must keep ordinary card-B");
  assert.equal(wideTop.index.has("after-1"), false, "rows outside the wide focus are still trimmed");

  // As soon as focus narrows, normal retention trims back to the limit.
  const narrowed = focusHostList(wide, "card-B", "card-B", false);
  assert.equal(narrowed.rows.length, HOST_LOADED_ROW_LIMIT);
  assert.ok(narrowed.index.has("card-B"));

  // Newer page pushing past the ceiling likewise keeps the focused top rows and cuts the far end.
  let forward = attached(all.slice(220, 220 + HOST_LOADED_ROW_LIMIT));
  forward = focusHostList(forward, "row-220", "row-269", false, { keepFirst: "row-220", keepLast: "row-999" });
  forward = { ...forward, afterId: "row-999", latestSeq: 2399 };
  const newerReq = beginHostNewer(forward);
  assert.ok(newerReq.token);
  forward = receiveHostNewer(newerReq.state, newerReq.token, page(all.slice(1000, 2400), 1, "epoch-A", 1000, 2400));
  assert.equal(forward.rows.length, HOST_MAX_LOADED_ROWS);
  for (let id = 220; id <= 269; id++) {
    assert.ok(forward.index.has(`row-${id}`), `newer page at ceiling must keep focused row-${id}`);
  }
});

test("following live appends stay capped at 780 or the opening-fill height without growing to the ceiling or shrinking", () => {
  // Part A: 780 rows in one growing run, 500 live appends with focus published after each -> stays 780.
  const base = Array.from({ length: HOST_LOADED_ROW_LIMIT }, (_, index) => ({
    ...row(`run-${index}`, index),
    type: index % 2 === 0 ? "tool_call" : "tool_result",
  }));
  let state = attached(base);
  state = focusHostList(state, state.rows[0].id, state.rows[state.rows.length - 1].id, true);
  for (let step = 0; step < 500; step++) {
    const seq = HOST_LOADED_ROW_LIMIT + step;
    const nextRow: HostTranscriptRow = { ...row(`run-${seq}`, seq), type: seq % 2 === 0 ? "tool_call" : "tool_result" };
    state = receiveHostChange(state, change(step + 2, [nextRow]));
    state = focusHostList(state, state.rows[0].id, state.rows[state.rows.length - 1].id, true);
    assert.equal(state.rows.length, HOST_LOADED_ROW_LIMIT);
    assert.equal(state.afterId, null);
  }
  assert.equal(state.rows[state.rows.length - 1].id, `run-${HOST_LOADED_ROW_LIMIT + 499}`);

  // Part B: opening fill raises a following list to 1400; 500 live appends + focus stay at 1400 (no shrink, no growth).
  const full = Array.from({ length: 1400 }, (_, index) => ({
    ...row(`fill-${index}`, index),
    type: index % 2 === 0 ? "tool_call" : "tool_result",
  }));
  let filled = attached(full.slice(1400 - HOST_LOADED_ROW_LIMIT));
  filled = focusHostList(filled, filled.rows[0].id, filled.rows[filled.rows.length - 1].id, true);
  let cursor = 1400 - HOST_LOADED_ROW_LIMIT;
  while (cursor > 0) {
    const nextStart = Math.max(0, cursor - 200);
    const backfill = beginHostBackfill(filled);
    assert.ok(backfill.token);
    filled = receiveHostBackfill(backfill.state, backfill.token, page(full.slice(nextStart, cursor), 1, "epoch-A", nextStart, cursor));
    cursor = nextStart;
    filled = focusHostList(filled, filled.rows[0].id, filled.rows[filled.rows.length - 1].id, true);
  }
  assert.equal(filled.rows.length, 1400);
  for (let step = 0; step < 500; step++) {
    const seq = 1400 + step;
    const nextRow: HostTranscriptRow = { ...row(`fill-${seq}`, seq), type: seq % 2 === 0 ? "tool_call" : "tool_result" };
    filled = receiveHostChange(filled, change(step + 2, [nextRow]));
    filled = focusHostList(filled, filled.rows[filled.rows.length - 20].id, filled.rows[filled.rows.length - 1].id, true);
    assert.equal(filled.rows.length, 1400);
    assert.equal(filled.afterId, null);
  }
  assert.equal(filled.rows[filled.rows.length - 1].id, "fill-1899");
});

test("detachHostList flips following to false without moving focus to rows[0], and bounds a no-focus list on older load", () => {
  const all = Array.from({ length: HOST_LOADED_ROW_LIMIT + 220 }, (_, i) => row(`d-${i}`, i));
  // With existing focus at the tail: detach preserves first/last and never moves focus to rows[0].
  let withFocus = attached(all.slice(220));
  withFocus = focusHostList(withFocus, `d-${all.length - 20}`, `d-${all.length - 1}`, true);
  withFocus = detachHostList(withFocus);
  assert.equal(withFocus.focus?.following, false);
  assert.equal(withFocus.focus?.first, `d-${all.length - 20}`);
  assert.equal(withFocus.focus?.last, `d-${all.length - 1}`);

  // With no focus published yet: detach still cuts the far bottom down to HOST_LOADED_ROW_LIMIT on an older load.
  let noFocus = detachHostList(attached(all.slice(220)));
  const req = beginHostBackfill(noFocus);
  assert.ok(req.token);
  noFocus = receiveHostBackfill(req.state, req.token, page(all.slice(0, 220), 1, "epoch-A", 0, 220));
  assert.equal(noFocus.rows.length, HOST_LOADED_ROW_LIMIT);
  assert.equal(noFocus.rows[0].id, "d-0");
  assert.ok(noFocus.afterId, "tail eviction recorded for newer paging");
});
