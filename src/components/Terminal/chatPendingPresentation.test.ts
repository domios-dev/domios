import { describe, expect, it } from "vitest";
import { deliveryReasonBelow, showSendingForDelivery } from "./chatPendingPresentation";

describe("pending message presentation", () => {
  it("puts quota and long turn waits below the bubble in every locale", () => {
    expect(deliveryReasonBelow("queued", "provider_limit_until:1800000000000")).toBe(true);
    expect(deliveryReasonBelow("queued", "active_turn_hold", true)).toBe(true);
    expect(deliveryReasonBelow("queued", "sending_after_stop")).toBe(true);
    expect(deliveryReasonBelow("written", "queued_in_turn", true)).toBe(true);
    expect(deliveryReasonBelow("queued", "launch_not_ready")).toBe(false);
    expect(deliveryReasonBelow("sending")).toBe(false);
    expect(deliveryReasonBelow("written")).toBe(false);
    expect(deliveryReasonBelow("failed")).toBe(false);
  });

  it("never claims sending for a held message, including quota waits", () => {
    expect(showSendingForDelivery("queued", false, false)).toBe(false);
    expect(showSendingForDelivery("sending", false, false)).toBe(true);
    expect(showSendingForDelivery("written", false, false)).toBe(true);
    expect(showSendingForDelivery("written", false, true)).toBe(false);
    expect(showSendingForDelivery("sending", true, false)).toBe(false);
    expect(showSendingForDelivery("uncertain", false, false)).toBe(false);
  });
});
