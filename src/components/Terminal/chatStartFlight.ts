import { OutcomeUnknown, RetryableMuxError } from "../../lib/streamMux";
import { SseCapacityError } from "../../lib/transportClient";

export function isInterruptedChatRead(error: unknown): boolean {
  return error instanceof RetryableMuxError || error instanceof SseCapacityError || error instanceof OutcomeUnknown
    || error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");
}
