// OpenCode's `task` tool runs a sub-agent in a child session; its row carries the neutral agent capability.
interface TaskPart {
  callID?: string;
  state?: { input?: unknown; output?: unknown; metadata?: unknown; status?: string };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const AGENT_STATES: Record<string, string> = { pending: "started", running: "running", completed: "completed", error: "failed" };

/** The child session id the running task reported, when it reported one. */
export function taskChildSession(part: TaskPart): string | undefined {
  return clean(record(part.state?.metadata).sessionId);
}

export function taskAgentFields(part: TaskPart): { summary: string; input: Record<string, unknown> } {
  const state = part.state ?? {};
  const input = record(state.input);
  const metadata = record(state.metadata);
  const model = record(metadata.model);
  const modelId = clean(model.providerID) && clean(model.modelID) ? `${clean(model.providerID)}/${clean(model.modelID)}` : undefined;
  const description = clean(input.description);
  const fields: Record<string, unknown> = {
    agent_call_id: clean(part.callID),
    agent_id: taskChildSession(part),
    agent_state: AGENT_STATES[String(state.status)] ?? "unknown",
    agent_description: description,
    agent_model: modelId,
    agent_result: state.status === "completed" ? clean(state.output) : undefined,
  };
  const agent = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  return { summary: description ?? clean(input.subagent_type) ?? "Agent", input: { ...input, ...agent } };
}
