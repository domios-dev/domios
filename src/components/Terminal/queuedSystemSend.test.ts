import { describe, expect, it } from "vitest";
import { applyDeliveryStatus, deliveryState, isStaleSystemHold, reconcileDeliveryStatusesModel, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";
import { hasHeldSystemSend, shouldReconcileOnTurnEnd } from "./useIdleHeldSendReconcile";

const held = (sendId: string, correlationId: string, system: boolean): ChatSendStatus => ({
  tab_id: "halley", send_id: sendId, state: "held", sequence: 1, ledger_id: "ledger", retained_from: 1, error: null, correlationId,
  ...(system ? { system_send: { content: "<domios from=\"report\">KICK REWORK STATUS</domios>", sent_at_ms: 1 } } : {}),
});
const sendFor = (status: ChatSendStatus): DeliverySend =>
  applyDeliveryStatus({ id: status.send_id, correlationId: status.correlationId ?? undefined, content: "opaque", sentAtMs: 1 }, status);

describe("stale queued system sends", () => {
  const staleReport = sendFor(held("kick-rework", "kick-token", true));
  const liveReport = sendFor(held("arrange", "arrange-token", true));
  const userSend = sendFor(held("mine", "mine-token", false));
  const current = [staleReport, liveReport, userSend];

  it("drops a held system send the daemon no longer lists, and settles an omitted user hold to uncertain without pruning it", () => {
    const snapshot = [held("arrange", "arrange-token", true)];
    const next = reconcileDeliveryStatusesModel(current, snapshot, current);
    expect(next.map((send) => send.id)).toEqual(["arrange", "mine"]);
    expect(deliveryState(next[0])).toBe("queued");
    // The user's own held send is never pruned by a snapshot, but leaves waiting state when omitted.
    expect(next[1].status?.state).toBe("submit_unconfirmed");
    expect(deliveryState(next[1])).toBe("uncertain");
  });

  it("keeps a held system send that is still listed, by send id or by its token", () => {
    expect(isStaleSystemHold(staleReport, [held("kick-rework", "other", true)])).toBe(false);
    expect(isStaleSystemHold(staleReport, [held("other", "kick-token", true)])).toBe(false);
    expect(isStaleSystemHold(staleReport, [])).toBe(true);
    expect(isStaleSystemHold(userSend, [])).toBe(false);
  });

  it("updates a held system send by send_id even when the daemon later reports a runtime-envelope correlationId", () => {
    const failedFromDaemon: ChatSendStatus = {
      tab_id: "halley",
      send_id: "kick-rework",
      state: "failed",
      sequence: 2,
      ledger_id: "ledger",
      retained_from: 1,
      error: "chat_backend_recipient_changed_before_write",
      correlationId: "runtime-envelope:27fd4ea4-8cf8-48d9-abac-f7c26b38659e",
    };
    const next = reconcileDeliveryStatusesModel([staleReport], [failedFromDaemon], [staleReport]);
    expect(next).toHaveLength(1);
    expect(deliveryState(next[0])).toBe("failed");
    expect(applyDeliveryStatus(staleReport, failedFromDaemon).status?.state).toBe("failed");
  });

  it("leaves a send that changed while the status read was in flight for the next read", () => {
    const requested = [{ ...staleReport, status: { ...staleReport.status!, sequence: 0 } }];
    expect(reconcileDeliveryStatusesModel([staleReport], [], requested)).toEqual([staleReport]);
  });
});


describe("reconciling held system sends when a turn ends", () => {
  const heldReport = sendFor(held("kick-rework", "kick-token", true));
  const heldUserSend = sendFor(held("mine", "mine-token", false));

  it("reads the status once on working -> idle while a system send is held", () => {
    expect(shouldReconcileOnTurnEnd("working", "idle", [heldReport])).toBe(true);
    expect(shouldReconcileOnTurnEnd("working", "waiting-on-user", [heldReport])).toBe(true);
  });

  it("stays quiet without a held system send or without a turn ending", () => {
    expect(shouldReconcileOnTurnEnd("working", "idle", [heldUserSend])).toBe(false);
    expect(shouldReconcileOnTurnEnd("working", "idle", [{ ...heldReport, dismissed: true }])).toBe(false);
    expect(shouldReconcileOnTurnEnd("idle", "idle", [heldReport])).toBe(false);
    expect(shouldReconcileOnTurnEnd(undefined, "idle", [heldReport])).toBe(false);
    expect(shouldReconcileOnTurnEnd("working", "working", [heldReport])).toBe(false);
    expect(hasHeldSystemSend([heldReport, heldUserSend])).toBe(true);
  });
});
