import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatQueueDivider } from "./ChatQueue";
import { queueLimitReason, showSendingForDelivery } from "./chatPendingPresentation";

it("shows one limit reason in the header for several queued messages", () => {
  const pendingReason = "provider_limit_until:1800000000000";
  const reason = queueLimitReason([pendingReason, pendingReason, pendingReason]);
  const markup = renderToStaticMarkup(<ChatQueueDivider count={3} reason={reason} />);
  expect(reason).toBeTruthy();
  expect(markup.split(reason!).length - 1).toBe(1);
  expect(queueLimitReason(["stopped_by_person", "awaiting_agent_ready"])).toBeUndefined();
});

it("keeps startup sending signs and excludes only the additional limit hold", () => {
  expect(showSendingForDelivery("queued", false, false, "provider_limit_until:1800000000000")).toBe(false);
  expect(showSendingForDelivery("queued", false, false, "awaiting_agent_ready")).toBe(true);
  expect(showSendingForDelivery("queued", false, false)).toBe(true);
  expect(showSendingForDelivery("queued", false, false, "active_turn_hold")).toBe(false);
  expect(showSendingForDelivery("queued", false, false, "stopped_by_person")).toBe(false);
  expect(showSendingForDelivery("queued", false, false, "stopped_by_agent")).toBe(false);
  expect(showSendingForDelivery("sending", false, false)).toBe(true);
  expect(showSendingForDelivery("written", false, false)).toBe(true);
  expect(showSendingForDelivery("written", false, true)).toBe(false);
});
