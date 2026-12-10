import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";

import type { DeliverySend } from "./chatDeliveryModel";
import { chunkMayChangeTrackedSend, createPendingEchoStamps, echoStampOf, type EchoStamp } from "./chatSendReconcileTrigger";
import { reconcileTrackedChatMessages, type ChatSendStatus } from "./chatSendStatus";
import { __setInvokeForTest } from "../../lib/bridge";
import { __setChatSendRepositoryForTest, ensureChatSendTabHydrated } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

beforeEach(() => __setChatSendRepositoryForTest(new MemoryChatSendRepository()));

const assistant: NormalizedChatMessage = { id: "a-1", type: "assistant", content: "streamed" };
const echo: NormalizedChatMessage = { id: "u-1", type: "user", content: "hello" };

function status(state: ChatSendStatus["state"], sendId = "send-1", itemId = "u-1"): ChatSendStatus {
  return {
    send_id: sendId, tab_id: "tab", state, error: null, ledger_id: "ledger", sequence: 1, retained_from: 1,
    correlationId: `token-${sendId}`,
    matched_row: { source: { source_session_id: "session", record: { kind: "structured", thread_id: "session", item_id: itemId } }, ordinal: 1 },
  };
}

function send(state?: ChatSendStatus["state"], extra: Partial<DeliverySend> = {}): DeliverySend {
  return { id: "local", content: "hello", sentAtMs: 1, correlationId: "token-send-1", ...(state ? { status: status(state) } : {}), ...extra };
}

test("streamed chunks without an echo for an awaiting send never read the ledger", () => {
  assert.equal(chunkMayChangeTrackedSend([assistant], [send("written")]), false, "assistant output cannot settle a send");
  assert.equal(chunkMayChangeTrackedSend([echo], []), false, "a tab with nothing tracked does no reconcile");
  assert.equal(chunkMayChangeTrackedSend([echo], [send("delivered"), send("failed"), send("held")]), false,
    "settled and queued sends already learn their changes from host status events");
  assert.equal(chunkMayChangeTrackedSend([echo], [send("written", { dismissed: true })]), false, "a dismissed send awaits nothing");
});

test("an echo row while a send awaits it reads the ledger once for its evidence", () => {
  assert.equal(chunkMayChangeTrackedSend([assistant, echo], [send("written")]), true);
  assert.equal(chunkMayChangeTrackedSend([echo], [send("submit_unconfirmed")]), true, "late evidence may still upgrade an uncertain send");
  assert.equal(chunkMayChangeTrackedSend([echo], [send()]), true, "an admission without a receipt still awaits its echo");
  assert.equal(chunkMayChangeTrackedSend([{ ...echo, type: "local_command" }], [send("written")]), true);
});

test("pending echo stamps are slim, match only their own row in the owning session and stay bounded", () => {
  const delivered = { ...status("delivered"), system_send: { content: "routed body", sent_at_ms: 1 } } as ChatSendStatus;
  const stamp = echoStampOf(delivered);
  assert.deepEqual(stamp, { send_id: "send-1", correlationId: "token-send-1", matched_row: delivered.matched_row },
    "a pending stamp keeps no payload");
  assert.equal(echoStampOf(status("written")), null);
  assert.equal(echoStampOf({ ...delivered, matched_row: undefined }), null);

  const pending = createPendingEchoStamps(2);
  pending.remember(stamp!);
  assert.deepEqual(pending.landedIn([assistant], "session"), []);
  assert.deepEqual(pending.landedIn([echo], "other-session"), [], "rows owned by another session never match");
  assert.deepEqual(pending.landedIn([{ ...echo, sourceSessionId: "other-session" }], "session"), []);
  assert.deepEqual(pending.landedIn([echo], "session").map((item) => item.send_id), ["send-1"]);

  pending.forget("send-1");
  assert.equal(pending.size, 0);
  for (const id of ["a", "b", "c"]) pending.remember(echoStampOf(status("delivered", id, `u-${id}`)) as EchoStamp);
  assert.equal(pending.size, 2, "the oldest pending stamp is dropped at the bound");
  assert.deepEqual(pending.landedIn([{ ...echo, id: "u-a" }], "session"), []);
  assert.deepEqual(pending.landedIn([{ ...echo, id: "u-c" }], "session").map((item) => item.send_id), ["c"]);
});

test("a chunk with nothing pending does no scan work", () => {
  const untouchable = new Proxy([] as NormalizedChatMessage[], { get() { throw new Error("rows were scanned"); } });
  assert.deepEqual(createPendingEchoStamps().landedIn(untouchable, "session"), []);
});

test("ledger reconciles coalesce per tab to one in flight plus one pending", async () => {
  await ensureChatSendTabHydrated("tab");
  let reads = 0;
  let release!: () => void;
  let started!: () => void;
  const firstReadStarted = new Promise<void>((resolve) => { started = resolve; });
  __setInvokeForTest(async <T,>(command: string) => {
    if (command !== "chat_send_status") return [] as T;
    reads++;
    if (reads === 1) {
      started();
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return [] as T;
  });

  const first = reconcileTrackedChatMessages("tab");
  await firstReadStarted;
  const overlapping = [1, 2, 3, 4].map(() => reconcileTrackedChatMessages("tab"));
  assert(overlapping.every((run) => run === first), "overlapping requests join the running reconcile");
  release();
  await first;
  assert.equal(reads, 2, "four overlapping requests cost exactly one follow-up read");
});
