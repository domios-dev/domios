import { describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { collapseRuntimeFailureRows } from "./runtimeFailureCollapse";

const row = (msg: NormalizedChatMessage) => ({ msg });

describe("collapseRuntimeFailureRows", () => {
  it("collapses three identical consecutive runtime failures into one card with count 3 and latest time", () => {
    const rows = [
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "Model server unreachable (http://127.0.0.1:18084, qwen4-35b-a3b): connection refused", timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "Model server unreachable (http://127.0.0.1:18084, qwen4-35b-a3b): connection refused", timestamp: "2026-12-09T10:00:10.000Z" }),
      row({ id: "f3", type: "system", systemSubtype: "turn_stop_reason", content: "Model server unreachable (http://127.0.0.1:18084, qwen4-35b-a3b): connection refused", timestamp: "2026-12-09T10:00:30.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.msg.id).toBe("f3");
    expect(collapsed[0]!.msg.repeatCount).toBe(3);
    expect(collapsed[0]!.msg.timestamp).toBe("2026-12-09T10:00:30.000Z");
  });

  it("collapses retry warnings and repeated failed turns across user messages when no assistant output intervened", () => {
    const base = "Model server unreachable (http://127.0.0.1:18084, qwen4-35b-a3b): connection refused";
    const rows = [
      row({ id: "u1", type: "user", content: "round 1", timestamp: "2026-12-09T10:00:00.000Z" }),
      row({ id: "w1", type: "system", systemSubtype: "runtime_warning", content: `${base}; retrying 1/4 in 5 s`, timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "w2", type: "status", content: `${base}; retrying 2/4 in 15 s`, timestamp: "2026-12-09T10:00:06.000Z" }),
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: base, timestamp: "2026-12-09T10:00:25.000Z" }),
      row({ id: "u2", type: "user", content: "round 2", timestamp: "2026-12-09T10:01:00.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: base, timestamp: "2026-12-09T10:01:25.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["u1", "u2", "f2"]);
    expect(collapsed[2]!.msg.repeatCount).toBe(4);
    expect(collapsed[2]!.msg.timestamp).toBe("2026-12-09T10:01:25.000Z");
  });

  it("never hides a different second failure reason", () => {
    const rows = [
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "HTTP 503 Service Unavailable", timestamp: "2026-12-09T10:00:05.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]!.msg.id).toBe("f1");
    expect(collapsed[0]!.msg.repeatCount).toBeUndefined();
    expect(collapsed[1]!.msg.id).toBe("f2");
    expect(collapsed[1]!.msg.repeatCount).toBeUndefined();
  });

  it("starts a new card when successful assistant output appears between identical failures", () => {
    const rows = [
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "a1", type: "assistant", content: "Back online.", timestamp: "2026-12-09T10:01:00.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:02:00.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["f1", "a1", "f2"]);
    expect(collapsed[0]!.msg.repeatCount).toBeUndefined();
    expect(collapsed[2]!.msg.repeatCount).toBeUndefined();
  });

  it("keeps owner-pressed stop rows uncollapsed and separates failures around them", () => {
    const rows = [
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" }),
      row({ id: "stop", type: "system", systemSubtype: "turn_stop_reason", content: "Turn cancelled by owner." }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["f1", "stop", "f2"]);
  });

  it("collapses consecutive reasonless failures separately from named failures", () => {
    const rows = [
      row({ id: "e1", type: "status", systemSubtype: "turn_stop_reason", content: "Turn completion reply failed: Provider refused: ", toolInput: { stopReason: "provider_refused" }, timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "e2", type: "status", systemSubtype: "turn_stop_reason", content: "Turn completion reply failed: Provider refused: ", toolInput: { stopReason: "provider_refused" }, timestamp: "2026-12-09T10:00:09.000Z" }),
      row({ id: "e3", type: "status", systemSubtype: "turn_stop_reason", content: "Turn completion reply failed: Provider refused: connection refused", toolInput: { stopReason: "provider_refused", reason: "connection refused" }, timestamp: "2026-12-09T10:00:20.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["e2", "e3"]);
    expect(collapsed[0]!.msg.repeatCount).toBe(2);
    expect(collapsed[0]!.msg.timestamp).toBe("2026-12-09T10:00:09.000Z");
    expect(collapsed[1]!.msg.repeatCount).toBeUndefined();
  });
});
