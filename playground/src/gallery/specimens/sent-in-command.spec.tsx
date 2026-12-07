import { useEffect, useState } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ToolCallBubble } from "../../../../packages/chat-ui/src/ToolCallBubble";
import { defineSpecimen } from "../types";

// A send that streamed in as a command keeps the command card; the message sits inside it without a second card.
const BODY = "SCOPE CORRECTION - stop, read carefully.\n\nYou are the sound_designer. Your brief was instruments ONLY. Please do not create any further sections, patterns, clips or lanes.";
const command = `domios send --tab fd7a64a6 "${BODY}"`;

function call(status: "running" | "done", error: boolean): NormalizedChatMessage {
  return {
    id: "send-1", type: "tool_call", content: status === "running" ? "" : command, toolId: "send-1", toolName: "Bash", toolKind: "command",
    toolStatus: status === "running" ? "running" : undefined,
    // Arguments still streaming: the command is not known yet, so the card starts as a command shell.
    toolInput: status === "running" ? {} : { command, description: "Send scope correction to sound designer" },
    ...(status === "done" ? { toolResult: error ? "Error: target tab is busy\nexit code: 1" : "OK (sent)", toolError: error } : {}),
  };
}

function SentInCommand({ outcome }: { outcome: "sent" | "failed" }) {
  const [message, setMessage] = useState(() => call("running", false));
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setMessage(call("done", outcome === "failed")), 300);
    return () => clearTimeout(timer);
  }, [outcome]);
  return <div style={{ width: 540, maxWidth: "100%" }}>
    <ToolCallBubble message={message} expanded={expanded} onToggle={setExpanded} resolveTabName={() => "SolarDriftSoundDesign"} onFocusTab={() => {}} />
  </div>;
}

export default defineSpecimen({
  id: "sent-in-command",
  title: "Send inside a command card",
  category: "Chat",
  where: "packages/chat-ui/src/codeterm/SentMessageBubble.tsx",
  stage: "wide",
  Component: SentInCommand,
  states: [
    { id: "sent", label: "Delivered", props: { outcome: "sent" } },
    { id: "failed", label: "Failed: one status, in the command header", props: { outcome: "failed" } },
  ],
});
