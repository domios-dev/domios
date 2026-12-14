import { describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { collapseRuntimeFailureRows } from "./runtimeFailureCollapse";
import { ownerStopEchoIds } from "./turnStopCopy";

const row = (msg: NormalizedChatMessage) => ({ msg });

describe("collapseRuntimeFailureRows", () => {
  it("collapses three identical consecutive runtime failures into one card with count 3, latest time, and absorbed source ids", () => {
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
    expect(collapsed[0]!.msg.collapsedSourceIds).toEqual(["f1", "f2", "f3"]);
  });

  it("counts failures only across retry warnings so two failed turns read ×2 and warnings never replace a failure card", () => {
    const base = "Model server unreachable (http://127.0.0.1:18084, qwen4-35b-a3b): connection refused";
    const twoFailedTurns = [
      row({ id: "u1", type: "user", content: "round 1", timestamp: "2026-12-09T10:00:00.000Z" }),
      row({ id: "w1", type: "system", systemSubtype: "runtime_warning", content: `${base}; retrying 1/4 in 5 s`, timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "w2", type: "status", content: `${base}; retrying 2/4 in 15 s`, timestamp: "2026-12-09T10:00:06.000Z" }),
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: base, timestamp: "2026-12-09T10:00:25.000Z" }),
      row({ id: "u2", type: "user", content: "round 2", timestamp: "2026-12-09T10:01:00.000Z" }),
      row({ id: "w3", type: "system", systemSubtype: "runtime_warning", content: `${base}; retrying 1/4 in 5 s`, timestamp: "2026-12-09T10:01:01.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: base, timestamp: "2026-12-09T10:01:25.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(twoFailedTurns);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["u1", "u2", "f2"]);
    expect(collapsed[2]!.msg.repeatCount).toBe(2);
    expect(collapsed[2]!.msg.timestamp).toBe("2026-12-09T10:01:25.000Z");

    const failureThenWarning = [
      row({ id: "u1", type: "user", content: "round 1", timestamp: "2026-12-09T10:00:00.000Z" }),
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: base, timestamp: "2026-12-09T10:00:25.000Z" }),
      row({ id: "u2", type: "user", content: "round 2", timestamp: "2026-12-09T10:01:00.000Z" }),
      row({ id: "w2", type: "system", systemSubtype: "runtime_warning", content: `${base}; retrying 1/4 in 5 s`, timestamp: "2026-12-09T10:01:05.000Z" }),
    ];
    const highestWins = collapseRuntimeFailureRows(failureThenWarning);
    expect(highestWins.map((entry) => entry.msg.id)).toEqual(["u1", "u2", "f1"]);
    expect(highestWins[2]!.msg.systemSubtype).toBe("turn_stop_reason");
    expect(highestWins[2]!.msg.repeatCount).toBeUndefined();
    expect(highestWins[2]!.msg.timestamp).toBe("2026-12-09T10:01:05.000Z");
    expect(highestWins[2]!.msg.collapsedSourceIds).toEqual(["f1", "w2"]);

    const warningsOnly = [
      row({ id: "w1", type: "system", systemSubtype: "runtime_warning", content: `${base}; retrying 1/4 in 5 s`, timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "w2", type: "system", systemSubtype: "runtime_warning", content: `${base}; retrying 2/4 in 15 s`, timestamp: "2026-12-09T10:00:06.000Z" }),
    ];
    const warningCollapsed = collapseRuntimeFailureRows(warningsOnly);
    expect(warningCollapsed).toHaveLength(1);
    expect(warningCollapsed[0]!.msg.id).toBe("w2");
    expect(warningCollapsed[0]!.msg.systemSubtype).toBe("runtime_warning");
    expect(warningCollapsed[0]!.msg.repeatCount).toBe(2);
  });

  it("never lets an owner-Stop echo join or swallow a real failure in either filter order", () => {
    const failureAfterStop = [
      row({ id: "owner-stop", type: "system", systemSubtype: "turn_stop_reason", content: "Turn cancelled by owner." }),
      row({ id: "echo", type: "system", systemSubtype: "turn_stop_reason", content: "Response interrupted" }),
      row({ id: "u2", type: "user", content: "try again" }),
      row({ id: "real-failure", type: "system", systemSubtype: "turn_stop_reason", content: "Response interrupted" }),
    ];
    const collapseFirst = collapseRuntimeFailureRows(failureAfterStop);
    const echoesA = ownerStopEchoIds(collapseFirst.map(({ msg }) => msg));
    const filteredAfterCollapse = collapseFirst.filter(({ msg }) => !echoesA.has(msg.id));
    expect(filteredAfterCollapse.map(({ msg }) => msg.id)).toEqual(["owner-stop", "u2", "real-failure"]);
    expect(filteredAfterCollapse[2]!.msg.repeatCount).toBeUndefined();

    const echoesB = ownerStopEchoIds(failureAfterStop.map(({ msg }) => msg));
    const collapseAfterFilter = collapseRuntimeFailureRows(failureAfterStop.filter(({ msg }) => !echoesB.has(msg.id)));
    expect(collapseAfterFilter.map(({ msg }) => msg.id)).toEqual(["owner-stop", "u2", "real-failure"]);
    expect(collapseAfterFilter[2]!.msg.repeatCount).toBeUndefined();

    const failureBeforeStop = [
      row({ id: "real-failure", type: "system", systemSubtype: "turn_stop_reason", content: "Response interrupted" }),
      row({ id: "u2", type: "user", content: "next" }),
      row({ id: "owner-stop", type: "system", systemSubtype: "turn_stop_reason", content: "Turn cancelled by owner." }),
      row({ id: "echo", type: "system", systemSubtype: "turn_stop_reason", content: "Response interrupted" }),
    ];
    const beforeCollapse = collapseRuntimeFailureRows(failureBeforeStop);
    const echoesC = ownerStopEchoIds(beforeCollapse.map(({ msg }) => msg));
    const afterEchoStrip = beforeCollapse.filter(({ msg }) => !echoesC.has(msg.id));
    expect(afterEchoStrip.map(({ msg }) => msg.id)).toEqual(["real-failure", "u2", "owner-stop"]);
    expect(afterEchoStrip[0]!.msg.repeatCount).toBeUndefined();
  });

  it("shows one failure once when a recovery note lands between its two copies", () => {
    const failure = (id: string) => row({ id, type: "status", systemSubtype: "turn_stop_reason", content: "opaque failure" });
    const recovery = row({ id: "recovery", type: "system", systemSubtype: "recovery_stopped", content: "Automatic recovery stopped: opaque failure." });
    const collapsed = collapseRuntimeFailureRows([failure("f1"), recovery, failure("f2")]);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["recovery", "f2"]);
    expect(collapsed[1]!.msg.collapsedSourceIds).toEqual(["f1", "f2"]);
  });

  it("never hides a different second failure reason", () => {
    const rows = [
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "HTTP 503 Service Unavailable", timestamp: "2026-12-09T10:00:05.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed).toBe(rows);
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]!.msg.repeatCount).toBeUndefined();
    expect(collapsed[1]!.msg.repeatCount).toBeUndefined();
  });

  it("starts a new card when successful assistant output appears between identical failures", () => {
    const rows = [
      row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "a1", type: "assistant", content: "Back online.", timestamp: "2026-12-09T10:01:00.000Z" }),
      row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:02:00.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed).toBe(rows);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["f1", "a1", "f2"]);
  });

  it("keeps reasonless failures of different stop-reason categories separate while collapsing same-category repeats", () => {
    const rows = [
      row({ id: "e1", type: "status", systemSubtype: "turn_stop_reason", content: "Turn completion reply failed: Provider refused: ", toolInput: { stopReason: "provider_refused" }, timestamp: "2026-12-09T10:00:01.000Z" }),
      row({ id: "e2", type: "status", systemSubtype: "turn_stop_reason", content: "Turn completion reply failed: Provider refused: ", toolInput: { stopReason: "provider_refused" }, timestamp: "2026-12-09T10:00:09.000Z" }),
      row({ id: "e3", type: "system", systemSubtype: "turn_stop_reason", content: "", toolInput: { stopReason: "error" }, timestamp: "2026-12-09T10:00:15.000Z" }),
      row({ id: "e4", type: "status", systemSubtype: "turn_stop_reason", content: "Turn completion reply failed: Provider refused: connection refused", toolInput: { stopReason: "provider_refused", reason: "connection refused" }, timestamp: "2026-12-09T10:00:20.000Z" }),
    ];
    const collapsed = collapseRuntimeFailureRows(rows);
    expect(collapsed.map((entry) => entry.msg.id)).toEqual(["e2", "e3", "e4"]);
    expect(collapsed[0]!.msg.repeatCount).toBe(2);
    expect(collapsed[0]!.msg.timestamp).toBe("2026-12-09T10:00:09.000Z");
    expect(collapsed[1]!.msg.repeatCount).toBeUndefined();
    expect(collapsed[2]!.msg.repeatCount).toBeUndefined();
  });

  it("reuses the collapsed card object reference while its count, timestamp, and absorbed ids are unchanged", () => {
    const f1 = row({ id: "f1", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:00:01.000Z" });
    const f2 = row({ id: "f2", type: "system", systemSubtype: "turn_stop_reason", content: "connection refused", timestamp: "2026-12-09T10:00:10.000Z" });
    const first = collapseRuntimeFailureRows([f1, f2]);
    const second = collapseRuntimeFailureRows([f1, f2]);
    expect(second[0]).toBe(first[0]);
  });
});
