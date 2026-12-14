import { oneLine, readable, toolSubject, toolWords } from "./permissionRequest.mjs";
import { makeRpcNotification, redactText } from "./protocol.mjs";

const TEXT_LIMIT = 2000;

/** Auto mode refuses without asking, so the person learns what did not run and why; other refusals show on the tool itself. */
export function reportDeniedAction({ emit, secrets }, threadId, turnId, msg, toolsById) {
  if (msg.decision_reason_type !== "classifier" || typeof msg.tool_use_id !== "string") return;
  const { tool, server } = toolWords(msg.tool_name);
  const call = toolsById?.get(msg.tool_use_id);
  const what = call ? toolSubject(call.toolName, call.input).filter(Boolean) : [];
  const name = server ? `${tool} from ${server}` : tool;
  const subject = call?.toolKind === "command" && what.length ? what : [`Use ${name}`, ...what];
  emit(makeRpcNotification("action/denied", {
    threadId,
    turnId,
    itemId: msg.tool_use_id,
    title: msg.agent_id ? "Auto mode did not allow this for a sub-agent" : "Auto mode did not allow this",
    subject: readable(redactText(subject.join("\n"), secrets), TEXT_LIMIT),
    // `message` is written for the model, so it never stands in for a missing reason.
    reason: oneLine(redactText(msg.decision_reason ?? "", secrets), TEXT_LIMIT) || "Claude gave no reason.",
  }));
}
