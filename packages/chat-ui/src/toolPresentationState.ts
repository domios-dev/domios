import type { NormalizedChatMessage, TimelineItem, ToolEvent } from "@codeterm/chat-core";
import { toolCommandShape } from "./codeterm/commandShape";
import { isSend } from "./codeterm/templates";

const RETAINED_COMMAND_LIMIT = 4096;
const retainedCommands = new Map<string, true>();

export function toolPresentationKey(message: NormalizedChatMessage, item?: TimelineItem): string {
  if (item?.kind !== "tool") return message.presentationKey ?? message.id;
  const session = message.sourceSessionId ?? "";
  if (item.event.stream) return `stream:${session}:${item.event.stream.flowId}`;
  if (item.event.toolRun) {
    const first = item.event.toolRun.members[0];
    const anchor = first?.toolId?.trim() || first?.id || message.id;
    return `run:${session}:${anchor}`;
  }
  const toolId = item.event.toolId?.trim();
  return toolId ? `tool:${session}:${toolId}` : message.id;
}

export function retainStreamedCommandShell(event: ToolEvent): boolean {
  if (event.kind !== "command" || event.stream || event.commandBatch || event.agents || event.toolRun) return false;
  const key = toolPresentationKey(event.message, { kind: "tool", event });
  if (!retainedCommands.has(key)) {
    if (toolCommandShape(event).kind === "group") return false;
    if (event.status !== "pending") return false;
    const input = event.message.toolInput;
    const running = event.message.toolStatus === "running" || input?.status === "inProgress";
    const described = [input?.command, input?.cmd, event.detail]
      .some((value) => typeof value === "string" && value.trim().length > 0);
    if (described && !running) return false;
    const shape = toolCommandShape(event);
    if (shape.kind === "codeterm" && isSend(shape.invocation)) return false;
  }
  retainedCommands.delete(key);
  retainedCommands.set(key, true);
  if (retainedCommands.size > RETAINED_COMMAND_LIMIT) retainedCommands.delete(retainedCommands.keys().next().value!);
  return true;
}
