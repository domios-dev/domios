import { askPerson, newRequestId } from "./askPerson.mjs";
import { hasLiveBackgroundTasks } from "./backgroundTasks.mjs";
import { MAX_PENDING_REQUESTS, redactText } from "./protocol.mjs";

const ACTIONS = new Set(["accept", "decline", "cancel"]);

function parseElicitationReply(result, error) {
  const action = !error && ACTIONS.has(result?.action) ? result.action : "cancel";
  const content = result?.content;
  return action === "accept" && content && typeof content === "object" && !Array.isArray(content)
    ? { action, content }
    : { action };
}

/** Forms and links of MCP servers. Never answers null: the SDK would then leave the server waiting. */
export function createElicitationHandler(ports) {
  const { turnId, getSession, pendingControls, secrets } = ports;
  return async (request, options) => {
    // Claude does not say who asks; without a running answer only background work can.
    const fromBackground = turnId === null;
    if (fromBackground && !hasLiveBackgroundTasks(getSession())) return { action: "cancel" };
    if (pendingControls.size >= MAX_PENDING_REQUESTS) return { action: "cancel" };
    const requestId = newRequestId("mcp");
    const text = (value) => (typeof value === "string" && value ? redactText(value, secrets) : undefined);
    return askPerson({
      ...ports,
      requestId,
      kind: "elicitation",
      method: "elicitation/request",
      params: {
        threadId: getSession()?.sessionId || "",
        turnId,
        requestId,
        ...(fromBackground ? { outlivesTurn: true } : {}),
        mode: request?.mode === "url" ? "url" : "form",
        serverName: text(request?.serverName),
        message: text(request?.message),
        title: text(request?.title),
        description: text(request?.description),
        // A sign-in link only works whole, so it is shown to the person as the server sent it.
        ...(request?.mode === "url" ? { url: request.url } : { requestedSchema: request?.requestedSchema }),
      },
      signal: options?.signal,
      stillWorks: fromBackground ? () => hasLiveBackgroundTasks(getSession()) : null,
      parseReply: parseElicitationReply,
      refused: () => ({ action: "cancel" }),
    });
  };
}
