import { canonicalJson } from "./canonicalJson";
import { activityCommand, activityLabel } from "@codeterm/plugin-sdk";
import type { ChatMsg } from "@codeterm/plugin-sdk";
import { object, text, list } from "./runtimeProtocol";
import { runtimeFileDiffs } from "./runtimeDiffs";
import { runtimeQuestions } from "./runtimeQuestions";
import { diffEdits } from "./fileDiffs";
import { parsedCommandFields } from "./commandActions";
import { oneLine, plainValue } from "./plainText";
import { namedInputs } from "./runtimeSkills";
import { agentToolWords, nameWords, toolError, toolOutput, valueLines, waitWords, webActionWords, webResults } from "./runtimeToolWords";

export function json(value: unknown): import("@codeterm/plugin-sdk").JsonValue {
  return JSON.parse(JSON.stringify(value));
}

function display(value: unknown): string {
  return typeof value === "string" ? value : canonicalJson(value, 2);
}

export function runtimeItem(raw: unknown, seq: number, previous?: ChatMsg): ChatMsg | undefined {
  const item = object(raw);
  const id = text(item.id);
  if (!id) return undefined;
  const row: ChatMsg = {id, seq: previous?.seq ?? seq, type: "tool_call", content: ""};
  if (previous?.timestamp) row.timestamp = previous.timestamp;
  switch (item.type) {
    case "userMessage": {
      row.type = "user";
      const parts = list(item.content).map(object);
      const words = parts.filter(p => p.type === "text").map(p => p.text).join("\n");
      row.content = [namedInputs(parts,words).join(" "),words].filter(Boolean).join("\n");
      const attachments = list(item.content).map(object).flatMap((p, index) => {
        if (p.type !== "image" && p.type !== "localImage") return [];
        const url = text(p.url);
        const data = url?.match(/^data:([^;]+);base64,(.*)$/);
        return [{id:`${id}-image-${index}`, mimeType:data?.[1] ?? "image/png",
          ...(data ? {data:data[2]} : url ? {url} : {}), ...(text(p.path) ? {path:String(p.path)} : {})}];
      });
      if (attachments.length) row.attachments = attachments;
      return row;
    }
    case "toolFlow": return {...row,type:"tool_flow",content:String(item.state ?? "")};
    case "sessionIntent": return {...row,type:"custom",sessionIntent:{...(text(item.title) ? {title:String(item.title)} : {}),...(text(item.objective) ? {goal:String(item.objective)} : {})}};
    case "sleep": row.toolTitle = "Wait"; row.toolSummary = waitWords(item.durationMs); break;
    case "agentMessage": case "plan":
      row.type = "assistant"; row.content = typeof item.text === "string" ? item.text : previous?.content ?? "";
      if (item.delivery === "async" && list(item.questions).length) {
        row.toolInput = item;
        row.interactive = runtimeQuestions(item.questions).map(question=>({type:"question" as const,id:question.id,toolUseId:id,prompt:question.text,options:question.options.map(option=>({...option})),multiSelect:question.multiSelect ?? false}));
      }
      return row;
    case "reasoning":
      row.type = "thinking"; row.collapsed = true;
      row.content = list(item.summary).join("\n") || list(item.content).join("\n"); return row;
    case "contextCompaction":
      return {...row, type:"system", content:"context compacted", systemSubtype:"contextCompaction", timelineMarker:{kind:"context_compaction"}};
    case "error":
      return {...row, type:"system", content:String(item.message ?? ""), systemSubtype:"api_error"};
    case "hookPrompt":
      return {...row, type:"system", systemSubtype:"hookPrompt", toolTitle:"Message from a hook",
        content:list(item.fragments).map(object).map(p => p.text ?? "").join("\n")};
    case "enteredReviewMode": case "exitedReviewMode": {
      const title = item.type === "enteredReviewMode" ? "Review started" : "Review finished";
      return {...row, type:"system", systemSubtype:String(item.type), toolTitle:title, content:text(item.review)?.trim() ? String(item.review) : title};
    }
    case "commandExecution":
      row.toolKind = "command"; row.toolDetail = activityCommand({toolInput:item});
      row.toolSummary = activityLabel(row);
      if (typeof item.aggregatedOutput === "string") row.toolResult = item.aggregatedOutput;
      else if (previous?.toolResult !== undefined) row.toolResult = previous.toolResult;
      if (typeof item.exitCode === "number") row.toolExitCode = item.exitCode;
      if (item.status === "interrupted") row.toolInterrupted = true;
      Object.assign(row, parsedCommandFields(item.commandActions));
      break;
    case "fileChange": {
      const diffs = runtimeFileDiffs(item.changes);
      row.toolKind = "edit"; row.fileDiffs = diffs;
      row.toolEdits = diffEdits(diffs);
      row.toolSummary = diffs.map(diff => diff.path).join("\n") || "File change";
      row.toolDetail = display(item);
      break;
    }
    case "mcpToolCall": case "dynamicToolCall": {
      const prefix = text(item.server) ?? text(item.namespace);
      row.toolKind = "generic"; row.toolName = [prefix,text(item.tool)].filter(Boolean).join(" · ");
      row.toolInput = item.arguments ?? null;
      row.toolTitle = [prefix,nameWords(item.tool)].filter(Boolean).join(" · ");
      const args = valueLines(item.arguments);
      if (args) {row.toolSummary = plainValue(item.arguments); row.toolDetail = args;}
      if (item.result != null || item.contentItems != null) row.toolResult = toolOutput(item.result ?? item.contentItems);
      if (item.error != null) {row.toolResult = toolError(item.error); row.toolError = true;}
      if (item.success === false || object(item.result).isError === true) row.toolError = true;
      break;
    }
    case "functionCallOutput":
      // Input another program gave Codex; no call row exists, so a bare result would stay hidden.
      row.toolKind = "generic"; row.toolName = text(item.name) ?? "input"; row.toolTitle = nameWords(item.name) || "Input";
      row.toolResult = toolOutput(item.output); row.toolSummary = oneLine(row.toolResult.startsWith("[{") ? "" : row.toolResult);
      row.toolInput = json({name:item.name,namespace:item.namespace}); row.toolError = false;
      break;
    case "webSearch": {
      const action = object(item.action);
      const query = text(item.query) || text(action.query) || list(action.queries).filter(entry => typeof entry === "string").join(", ");
      row.toolKind = "web"; row.toolTitle = webActionWords(action.type) ?? "Web search"; row.toolSummary = query || text(action.url) || "";
      row.toolRichResult = json({kind:"web",query:query || undefined,action:webActionWords(action.type),url:action.url ?? undefined,pattern:action.pattern ?? undefined,
        resultCount:Array.isArray(item.results) ? item.results.length : undefined});
      if (item.results != null) row.toolResult = webResults(item.results);
      break;
    }
    case "imageView": case "imageGeneration":
      row.toolKind = "image"; row.toolSummary = String(item.savedPath ?? item.path ?? item.revisedPrompt ?? "");
      row.toolRichResult = json({kind:"image",origin:item.type === "imageGeneration" ? "generated" : "viewed",path:item.savedPath ?? item.path,prompt:item.revisedPrompt,status:item.status});
      if (text(item.result)) row.toolResult = String(item.result).startsWith("data:") || String(item.result).startsWith("[image omitted:") || item.type === "imageView"
        ? String(item.result) : `data:image/png;base64,${item.result}`;
      break;
    case "collabAgentToolCall": case "subAgentActivity": {
      if (item.type === "collabAgentToolCall" && !list(item.receiverThreadIds).length) {
        if (item.tool === "spawnAgent") return undefined;
        row.toolKind = "generic"; row.toolName = text(item.tool) ?? "collabAgentToolCall"; row.toolTitle = agentToolWords(item.tool);
        break;
      }
      const agent = String(item.agentThreadId ?? list(item.receiverThreadIds)[0] ?? id);
      const status = String(item.kind ?? object(object(item.agentsStates)[agent]).status ?? "");
      row.toolKind = "agent"; row.toolName = "agent_activity"; row.toolSummary = agent;
      row.toolInput = json({agent_id:agent,agent_path:item.agentPath,agent_state:({pendingInit:"started",errored:"failed",shutdown:"closed"} as Record<string,string>)[status] ?? status,
        agent_call_id:id,agent_description:item.prompt,agent_model:item.model,
        agent_reasoning_effort:item.reasoningEffort,agent_ordinal:item.ordinal,
        agent_result:object(object(item.agentsStates)[agent]).message});
      break;
    }
    case "planUpdate":
      row.toolName = "update_plan"; row.toolTitle = "Plan"; row.toolSummary = String(item.explanation ?? "");
      row.toolInput = json({plan:list(item.plan),explanation:item.explanation});
      row.toolResult = list(item.plan).map(object).map(step => `${({completed:"✓",inProgress:"→"} as Record<string,string>)[String(step.status)] ?? "○"} ${step.step ?? ""}`).join("\n") || "No steps"; break;
    default: return undefined;
  }
  row.toolId = id; row.toolName ??= String(item.type); row.toolInput ??= item;
  if (row.toolSummary !== undefined) row.toolArgs = row.toolKind === "command" ? row.toolDetail : row.toolSummary;
  row.collapsed = true;
  if (typeof item.durationMs === "number") row.toolDurationMs = item.durationMs;
  if (row.toolError == null) {
    if (typeof item.exitCode === "number") row.toolError = item.exitCode !== 0;
    else if (["failed","declined","error"].includes(String(item.status))) row.toolError = true;
    else if (item.status === "completed") row.toolError = false;
  }
  return row;
}

export function runtimeItems(raw:unknown, seq:number): ChatMsg[] {
  const item=object(raw);
  const receivers=list(item.receiverThreadIds);
  if(item.type === "collabAgentToolCall" && receivers.length) return receivers.flatMap((receiver,index)=>{
    const row=runtimeItem({...item,id:`${item.id}:${receiver}`,receiverThreadIds:[receiver],...(item.tool === "spawnAgent" ? {ordinal:index+1} : {})},seq+index);
    return row ? [row] : [];
  });
  const row=runtimeItem(raw,seq);
  return row ? [row] : [];
}
