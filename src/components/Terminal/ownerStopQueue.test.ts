import { describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { DeliverySend } from "./chatDeliveryModel";
import { queuedReleasedByStop } from "./ownerStopQueue";

const T = Date.UTC(2026, 11, 7, 12, 0, 0);
const row = (msg: NormalizedChatMessage) => ({ msg });
const user = (id: string): NormalizedChatMessage => ({ id, type: "user", content: id, correlationId: `c-${id}` } as NormalizedChatMessage);
const send = (id: string, sentAtMs: number): DeliverySend => ({
  id: `local-${id}`, correlationId: `c-${id}`, content: id, sentAtMs,
  status: { tab_id: "t", send_id: id, correlationId: `c-${id}`, state: "delivered", ledger_id: "l", sequence: 1, retained_from: 1, error: null },
} as DeliverySend);
const stop: NormalizedChatMessage = { id: "stop", type: "system", systemSubtype: "turn_stop_reason", content: "Turn cancelled by owner.", timestamp: new Date(T).toISOString() };

describe("queuedReleasedByStop", () => {
  it("counts the messages that were waiting when the owner pressed Stop, not one typed after it", () => {
    const rows = [row(stop), row(user("q1")), row(user("q2")), row(user("typed"))];
    const sends = [send("q1", T - 5000), send("q2", T - 2000), send("typed", T + 3000)];
    expect([...queuedReleasedByStop(rows, sends)]).toEqual([["stop", 2]]);
  });

  it("says nothing when the Stop only stopped", () => {
    const rows = [row(stop), row({ id: "a", type: "assistant", content: "ok" }), row(user("q1"))];
    expect(queuedReleasedByStop(rows, [send("q1", T - 5000)]).size).toBe(0);
    expect(queuedReleasedByStop([row({ ...stop, content: "Response interrupted" }), row(user("q1"))], [send("q1", T - 5000)]).size).toBe(0);
  });
  it("counts exact joined source claimants once without granting ambiguous per-send row actions", () => {
    const sends = [send("q1", T - 5000), send("q2", T - 2000)].map((item, index) => ({ ...item,
      status: { ...item.status!, matched_row: { source: { source_session_id: "own", record: {
        kind: "structured" as const, thread_id: "own", item_id: "joined" } }, ordinal: index + 1 } } }));
    const joined = { ...user("joined"), sourceSessionId: "own" };
    expect([...queuedReleasedByStop([row(stop), row(joined), row({ ...joined, id: "joined-part", sourceMessageId: "joined" })], sends)])
      .toEqual([["stop", 2]]);
  });
});
