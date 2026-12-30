import { expect, it } from "vitest";
import { OutcomeUnknown, RetryableMuxError } from "../../lib/streamMux";
import { isInterruptedChatRead } from "./chatStartFlight";

it("treats TimeoutError alongside AbortError, RetryableMuxError, and OutcomeUnknown as interrupted reads", () => {
  expect(isInterruptedChatRead(new DOMException("The operation timed out.", "TimeoutError"))).toBe(true);
  expect(isInterruptedChatRead(new DOMException("Aborted", "AbortError"))).toBe(true);
  expect(isInterruptedChatRead(new RetryableMuxError("/api/tabs/t/chat-raw/start", "lost"))).toBe(true);
  expect(isInterruptedChatRead(new OutcomeUnknown("POST", "/api/tabs/t/chat-raw/start"))).toBe(true);
  expect(isInterruptedChatRead(new Error("request_busy"))).toBe(false);
});
