import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

type Entry = Record<string, unknown>;

export const SESSION = "5f0c1a52-6d0e-4d0f-9a55-0d3f6f2f7a10";

function uuid(name: string): string {
  const hex = createHash("sha256").update(name).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Writes the transcript a CLI session of `turns` turns leaves on disk, compacting after each listed turn. */
export function scriptedSession(turns: number, compactAfter: number[] = [], cwd = "/opaque") {
  const records: Entry[] = [];
  let parent: string | null = null;
  const push = (name: string, fields: Entry, linked = true) => {
    const id = uuid(name);
    records.push({
      parentUuid: linked ? parent : null, isSidechain: false, userType: "external", cwd, sessionId: SESSION,
      version: "2.1.0", uuid: id, timestamp: new Date(Date.UTC(2026, 0, 1) + records.length * 1000).toISOString(), ...fields,
    });
    parent = id;
    return id;
  };
  const user = (name: string, content: unknown, fields: Entry = {}) =>
    push(name, { type: "user", message: { role: "user", content }, ...fields });
  const assistant = (name: string, id: string, block: Entry, fields: Entry = {}, message: Entry = {}) =>
    push(name, { type: "assistant", message: {
      id, type: "message", role: "assistant", model: "opaque-model", stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 7 }, content: [block], ...message,
    }, ...fields });
  const synthetic = { model: "<synthetic>", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } };

  for (let turn = 1; turn <= turns; turn += 1) {
    user(`prompt-${turn}`, `question ${turn}`);
    assistant(`think-${turn}`, `msg_${turn}`, { type: "thinking", thinking: `thought ${turn}` });
    assistant(`call-${turn}`, `msg_${turn}`, { type: "tool_use", id: `tool_${turn}`, name: "Read", input: { file_path: `/f/${turn}` } });
    user(`result-${turn}`, [{ type: "tool_result", tool_use_id: `tool_${turn}`, content: `output ${turn}` }]);
    assistant(`answer-${turn}`, `msg_${turn}b`, { type: "text", text: `answer ${turn}` });
    if (compactAfter.includes(turn)) {
      const logicalParentUuid = parent;
      push(`boundary-${turn}`, {
        type: "system", subtype: "compact_boundary", content: "opaque", logicalParentUuid,
        compactMetadata: { trigger: "auto", preTokens: 1000 },
      }, false);
      user(`summary-${turn}`, `summary ${turn}`, { isCompactSummary: true, isVisibleInTranscriptOnly: true });
    }
  }
  user("stopped", "unanswered question");
  const bookkeeping = assistant("bookkeeping", "synthetic_1", { type: "text", text: "opaque bookkeeping" },
    { isApiErrorMessage: false }, synthetic);
  user("after", "next question");
  const apiError = assistant("api-error", "synthetic_2", { type: "text", text: "opaque failure" },
    { isApiErrorMessage: true, error: "rate_limit" }, synthetic);
  user("command", "<command-name>/opaque</command-name>");
  const commandOutput = assistant("command-output", "synthetic_3", { type: "text", text: "opaque command output" },
    { isApiErrorMessage: false }, synthetic);
  return { records, bookkeeping, apiError, commandOutput, text: `${records.map(record => JSON.stringify(record)).join("\n")}\n` };
}

/** Puts records on disk where a CLI session of this id, or one of its sub-agents, keeps them. */
export function storeTranscript(configDir: string, cwd: string, sessionId: string, records: readonly object[], agentId?: string): string {
  const project = path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const file = agentId ? path.join(project, sessionId, "subagents", `agent-${agentId}.jsonl`) : path.join(project, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  return file;
}
