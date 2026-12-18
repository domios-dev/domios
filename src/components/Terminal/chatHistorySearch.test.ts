import assert from "node:assert/strict";
import { test } from "node:test";
import { REST_READ_TIMEOUT_MS } from "../../lib/restTimeoutPolicy";
import { readChatHistoryPage, readOlderChatStep, type OlderChatPage } from "./chatHistorySearch";

const MB = 1024 * 1024;
/** A source of `size` pages; `rowsAt` says how many conversation rows each page adds. */
function step(size: number, rowsAt: (page: number) => number, options: { wanted?: number; bytes?: number; away?: () => boolean } = {}) {
  const requests: number[] = [], shown: number[] = [];
  let total = 0;
  const end = readOlderChatStep({
    before: size, wanted: options.wanted ?? 100, readerAway: options.away,
    loadPage: async before => { requests.push(before); return { cursor: before - 1, consumedBytes: options.bytes ?? MB, rows: 0 }; },
    onPage: page => { total += rowsAt(page.cursor); shown.push(total); return total; },
  });
  return end.then(result => ({ result, requests, shown, next: requests[requests.length - 1] - 1 }));
}

test("hands over every page as it arrives and stops once enough rows are there", async () => {
  const { result, shown } = await step(500, () => 30);
  assert.equal(result, "enough");
  assert.deepEqual(shown, [30, 60, 90, 120]);
});

test("keeps going through a command-heavy stretch that gives a few rows per page", async () => {
  const { result, requests } = await step(500, () => 3);
  assert.equal(result, "enough");
  assert.equal(requests.length, 34);
});

test("crosses silent pages, rests after eight in a row, and the next step continues from there", async () => {
  const first = await step(500, () => 0);
  assert.equal(first.result, "silent");
  assert.equal(first.requests.length, 8);
  assert.equal((await step(first.next, () => 100)).requests[0], first.next);
  const gapped = await step(500, page => page % 8 === 0 ? 1 : 0, { wanted: 5 });
  assert.equal(gapped.result, "enough");
});

test("one step stays bounded in pages and in bytes", async () => {
  assert.deepEqual(await step(500, () => 1).then(({ result, requests }) => [result, requests.length]), ["paused", 64]);
  assert.deepEqual(await step(500, () => 0, { bytes: 5 * MB }).then(({ result, requests }) => [result, requests.length]), ["silent", 2]);
  assert.deepEqual(await step(500, () => 1, { bytes: 32 * MB }).then(({ result, requests }) => [result, requests.length]), ["paused", 2]);
});

test("stops when the reader went elsewhere", async () => {
  let pages = 0;
  assert.equal((await step(500, () => 1, { away: () => ++pages === 3 })).requests.length, 3);
});

test("reaching the first message ends the step, with or without rows", async () => {
  assert.equal((await step(2, () => 0)).result, "beginning");
  assert.equal((await step(2, () => 100)).requests.length, 1);
  assert.equal((await step(1, () => 100)).result, "beginning");
});

test("the oldest message still kept is not called the beginning", async () => {
  assert.equal(await readOlderChatStep({ before: 100, wanted: 100, onPage: () => 5,
    loadPage: async () => ({ cursor: 0, consumedBytes: 0, rows: 5, olderLost: true }) }), "lost");
});

for (const cursor of [100, 101, -1]) {
  test(`a source that does not move back (${cursor}) is an error without another request`, async () => {
    let requests = 0;
    const end = await readOlderChatStep({ before: 100, wanted: 100, onPage: () => assert.fail("no page"),
      loadPage: async (): Promise<OlderChatPage> => { requests++; return { cursor, consumedBytes: 0, rows: 0 }; } });
    assert.equal(end, "stalled");
    assert.equal(requests, 1);
  });
}

test("a refused page ends the step", async () => {
  assert.equal(await readOlderChatStep({ before: 100, wanted: 100, onPage: () => 0, loadPage: async () => null }), "dropped");
});

test("a page deadline aborts an unresponsive request and leaves the lifetime valid for retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lifetime = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const read = readChatHistoryPage(lifetime.signal, signal => {
    requestSignal = signal;
    return new Promise<OlderChatPage>(() => {});
  });
  const rejected = assert.rejects(read, { name: "TimeoutError" });
  await Promise.resolve();
  assert.equal(requestSignal?.aborted, false);
  t.mock.timers.tick(REST_READ_TIMEOUT_MS - 1);
  assert.equal(requestSignal?.aborted, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(requestSignal?.aborted, true);
  assert.equal(lifetime.signal.aborted, false);

  const page = { cursor: 0, consumedBytes: 42, rows: 1 };
  assert.deepEqual(await readChatHistoryPage(lifetime.signal, async () => page), page);
});

test("leaving the chat settles its read even if the request ignores cancellation", async () => {
  const lifetime = new AbortController();
  const read = readChatHistoryPage(lifetime.signal, () => new Promise<OlderChatPage>(() => {}));
  await Promise.resolve();
  lifetime.abort();
  await assert.rejects(read, { name: "AbortError" });
});
