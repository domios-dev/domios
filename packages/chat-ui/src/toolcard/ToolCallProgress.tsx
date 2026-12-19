import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { toolCallProgress } from "./toolCallProgressModel";
import { useVisibleSecondClock } from "../visibleClock";

export function ToolCallProgress({message}: {message: NormalizedChatMessage}) {
  const running = message.toolStatus === "running";
  const now = useVisibleSecondClock(running);
  return <span role="timer" aria-live="off" aria-label="Tool call progress" className="shrink-0 tabular-nums">{toolCallProgress(message, now)}</span>;
}
