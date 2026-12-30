import assert from "node:assert/strict";
import { test } from "node:test";
import { REST_READ_TIMEOUT_MS } from "../../lib/restTimeoutPolicy";
import { readChatHistoryPage } from "./chatHistorySearch";

test("a page deadline aborts an unresponsive request and leaves the lifetime valid for retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lifetime = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const read = readChatHistoryPage(lifetime.signal, signal => {
    requestSignal = signal;
    return new Promise<string>(() => {});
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

  const page = { ok: true };
  assert.deepEqual(await readChatHistoryPage(lifetime.signal, async () => page), page);
});

test("leaving the chat settles its read even if the request ignores cancellation", async () => {
  const lifetime = new AbortController();
  const read = readChatHistoryPage(lifetime.signal, () => new Promise<string>(() => {}));
  await Promise.resolve();
  lifetime.abort();
  await assert.rejects(read, { name: "AbortError" });
});
