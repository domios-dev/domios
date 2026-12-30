import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptChange, HostTranscriptPage, HostTranscriptRow } from "./hostTranscript";
import { beginHostAttach, beginHostBackfill, closeHostList, createHostList, receiveHostBackfill, receiveHostChange,
  receiveHostPage, resolveHostRowTarget } from "./hostTranscriptModel";
import { HostTranscriptReader, type HostTranscriptPort } from "./hostTranscriptReader";
import { liveRowHash, liveRowHashHex } from "./liveRowAppend";

const row = (id: string, seq: number, content = "opaque"): HostTranscriptRow => ({ id, seq, type: "assistant", content });
const page = (rows: HostTranscriptRow[], revision = 1, epoch = "epoch-A", start = 10, end = 20): HostTranscriptPage =>
  ({ epoch, revision, rows, start, end, older: "available" });
const change = (revision: number, upserts: HostTranscriptRow[] = [], epoch = "epoch-A"): HostTranscriptChange =>
  ({ epoch, revision, upserts, removals: [], appends: [] });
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
  const pending = receiveHostChange(beginHostAttach(state), change(4, [row("gap", 3)]));
  const after = receiveHostPage(pending, pending.generation, page([row("replacement", 2)], 2));
  assert.equal(after.phase, "resync"); assert.equal(after.rows, state.rows);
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
  const first = beginHostBackfill(attached([row("tail", 15)]));
  const second = beginHostBackfill(first.state);
  assert.ok(first.token); assert.ok(second.token);
  const oldest = receiveHostBackfill(second.state, second.token, { ...page([row("oldest", 1)], 1, "epoch-A", 0, 10), older: "lost" });
  const next = receiveHostBackfill(oldest, first.token, page([row("middle", 6)], 1, "epoch-A", 5, 10));
  assert.deepEqual(next.rows.map(value => value.id), ["oldest", "middle", "tail"]);
  assert.equal(next.older, "lost"); assert.equal(next.start, 0); assert.equal(next.phase, "attached");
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
    return this.pages === 1 ? this.response.promise : page([...this.rows.values()], this.revision);
  }
  async backfill() { return page([row("history", 0)], this.revision, "epoch-A", 0, 10); }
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
