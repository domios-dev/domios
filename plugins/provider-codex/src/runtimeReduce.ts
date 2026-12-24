import { goalIntent } from "./runtimeGoal";
import { findingsRow, saidStart } from "./runtimeReview";
import type { RuntimeContext, JsonValue, RuntimeFrame, RuntimeReduction, AgentEvent, ChatMsg, TokenUsage } from "@codeterm/plugin-sdk";
import { isSideLimit, rateLimitEvents, sideLimitEvents } from "./runtimeUsage";
import { object, text, list, serverRequestMethods } from "./runtimeProtocol";
import { json, runtimeItem } from "./runtimeMessages";
import { rerouteWords } from "./runtimeToolWords";
import { runtimeError } from "./runtimeErrors";
import { modelRefusal } from "./modelRefusal";
import {outputLimit} from "../../provider-shared/outputLimit";
import { loginCompleted } from "./runtimeLogin";
import { notificationAuth } from "./runtimeAuth";
import { runtimeQuestions } from "./runtimeQuestions";
import { runtimeElicitation, runtimePrompt } from "./runtimePrompts";
import { rememberChildEdit, type EditedFiles } from "./runtimeApprovals";
import { MCP_SIGN_IN_COMPLETED, mcpSignInRow } from "./runtimeMcp";
import { MCP_STARTUP_STATUS, SETUP_WARNINGS, SIGN_IN_COMPLETED, SIGN_IN_STARTED, hookWarningRow, mcpStartupWarningRow, parseMcpStartupUpdate, setupWarning, setupWarningHash, setupWarningRow, signInRow, windowsStoreShellWarningRow, type McpStartupFailure } from "./runtimeWarnings";
import { AUTO_REVIEW, AUTO_WARNING, autoReviewRow, autoWarningRow } from "./runtimeAutoReviews";
import { codexReportedSettings } from "./runtimeSettings";
import { abandonOpenTurn, interruptPendingCalls, runningCallStatus, stampToolLifecycle, type RuntimeItem } from "./runtimeAbandonedTurns";
import { recordAgentAction, reduceRuntimeAgents, type RuntimeAgents } from "./runtimeAgents";
import { threadStatus, turnOutcome, requestDetail, withDetail } from "./runtimeTurnStatus";
import { canExtend, compactState, markClosed, markOpen } from "./runtimeStateBudget";
import { budgetReduction } from "./runtimeBatchBudget";

const FINDINGS_CAP = 64 * 1024;
interface ReduceState {
  epoch: number;
  bindingNonce: string;
  threadId?: string;
  seq: number;
  items: Record<string,RuntimeItem>;
  completed: string[];
  compacted: string[];
  evidenced: string[];
  questions?:string[];
  activeTurnId?: string;
  abandoned?: string[];
  parents?:Record<string,string>;
  childActive?:Record<string,string>;
  childCompleted?:string[];
  rateLimitSnapshot?:Record<string,unknown>;
  reasoning?:Record<string,{summary:string[]; content:string[]}>;
  agents?:RuntimeAgents;
  compacting?:string;
  /** Compactions told in one form only: items count up, the older notification counts down. */
  compactions?:{turnId?:string;unpaired:number;older:number};
  review?:{turnId:string;id:string;findings:string};
  reviewModeTurnId?: string;
  reviewInnerTurnId?: string;
  configWarnings?:{seen:string[]; pending:Array<{hash:string; words:string}>};
  mcpStartup?:{starting:string[]; failed:McpStartupFailure[]; told:boolean};
  windowsStoreShellWarned?: boolean;
  open?:string[];
  childEdits?:Record<string,EditedFiles>;
}
function copyReducerState(state: ReduceState): ReduceState {
  const items: Record<string,RuntimeItem> = Object.create(null);
  for (const [id,row] of Object.entries(state.items)) items[id] = {...row};
  const copy: ReduceState = {...state,items,completed:[...state.completed],compacted:[...state.compacted],evidenced:[...state.evidenced]};
  for (const key of ["questions","abandoned","childCompleted","open"] as const) {
    const values = state[key];
    if (values) copy[key] = [...values];
  }
  if (state.parents) copy.parents = Object.assign(Object.create(null),state.parents);
  if (state.childEdits) copy.childEdits = {...state.childEdits};
  if (state.compactions) copy.compactions = {...state.compactions};
  if (state.review) copy.review = {...state.review};
  if (state.childActive) copy.childActive = {...state.childActive};
  if (state.configWarnings) copy.configWarnings = {seen:[...(state.configWarnings.seen ?? [])],pending:(state.configWarnings.pending ?? []).map(entry => ({...entry}))};
  if (state.mcpStartup) copy.mcpStartup = {starting:[...(state.mcpStartup.starting ?? [])],failed:(state.mcpStartup.failed ?? []).map(entry => ({...entry})),told:state.mcpStartup.told === true};
  if (state.agents) copy.agents = {...state.agents,rows:Object.assign(Object.create(null),state.agents.rows)};
  if (state.reasoning) copy.reasoning = Object.fromEntries(Object.entries(state.reasoning)
    .map(([id,parts]) => [id,{summary:[...parts.summary],content:[...parts.content]}]));
  return copy;
}
function initial(ctx: RuntimeContext, raw: JsonValue): ReduceState {
  const state = object(raw);
  if (state.epoch === ctx.epoch && state.bindingNonce === ctx.bindingNonce && state.threadId === ctx.threadId) {
    return copyReducerState(state as unknown as ReduceState);
  }
  const fresh: ReduceState = {epoch:ctx.epoch,bindingNonce:ctx.bindingNonce,threadId:ctx.threadId,seq:0,items:Object.create(null),completed:[],compacted:[],evidenced:[],activeTurnId:ctx.activeTurnId};
  // Codex reports broken settings before it opens the chat that has to show them.
  const early = state.epoch === ctx.epoch && !state.threadId ? (state as unknown as ReduceState).configWarnings : undefined;
  const earlyMcp = state.epoch === ctx.epoch && !state.threadId ? (state as unknown as ReduceState).mcpStartup : undefined;
  return {
    ...fresh,
    ...(early ? {configWarnings:{seen:[...(early.seen ?? [])],pending:(early.pending ?? []).map(entry => ({...entry}))}} : {}),
    ...(earlyMcp ? {mcpStartup:{starting:[...(earlyMcp.starting ?? [])],failed:(earlyMcp.failed ?? []).map(entry => ({...entry})),told:earlyMcp.told === true}} : {}),
  };
}
function timing(params: Record<string,unknown>): {startedAt?:number; completedAt?:number} {
  const turn = object(params.turn);
  return {
    ...(typeof turn.startedAt === "number" && turn.startedAt >= 0 ? {startedAt:turn.startedAt * 1000} : {}),
    ...(typeof turn.completedAt === "number" && turn.completedAt >= 0 ? {completedAt:turn.completedAt * 1000} : {}),
  };
}
function usage(params: Record<string,unknown>): TokenUsage | undefined {
  const token = object(params.tokenUsage);
  const total = object(token.total);
  if (typeof total.inputTokens !== "number" || typeof total.outputTokens !== "number") return undefined;
  return {...(typeof total.costUsd === "number" && Number.isFinite(total.costUsd) && total.costUsd >= 0 ? {cost_micros:Math.round(total.costUsd * 1e6)} : {}),input_tokens:total.inputTokens,output_tokens:total.outputTokens,
    ...(typeof total.cacheWriteInputTokens === "number" ? {cache_write_tokens:total.cacheWriteInputTokens} : {}),
    ...(typeof total.cachedInputTokens === "number" ? {cache_read_tokens:total.cachedInputTokens} : {}),
    ...(typeof object(token.last).totalTokens === "number" ? {used_tokens:Number(object(token.last).totalTokens)} : {}),
    ...(typeof token.modelContextWindow === "number" ? {window_tokens:token.modelContextWindow} : {})};
}
function sendEvidence(ctx: RuntimeContext, item: Record<string,unknown>, turnId: string | undefined): AgentEvent | undefined {
  if (item.type !== "userMessage" || !turnId) return undefined;
  const sendId = text(item.clientId);
  const claim = ctx.claimedSends.find(c => c.sendId === sendId && c.threadId === ctx.threadId);
  if (!claim) return undefined;
  const parts = list(item.content).map(object);
  const content = parts.filter(p => p.type === "text").map(p => p.text).join("\n");
  if (content !== claim.input.text) return undefined;
  const images = parts.filter(p => p.type === "image" || p.type === "localImage");
  if (claim.input.attachments.length > 0 && images.length > 0) {
    if (images.length !== claim.input.attachments.length) return undefined;
    if (!images.every((image,index) => {
      const expected = claim.input.attachments[index];
      if (expected.data) return image.type === "image" && image.url === `data:${expected.mimeType};base64,${expected.data}`;
      if (expected.url) return image.type === "image" && image.url === expected.url;
      return !!expected.path && image.type === "localImage" && image.path === expected.path;
    })) return undefined;
  }
  return {kind:"sendEvidence",threadId:claim.threadId,sendId:claim.sendId,turnId,...(text(item.id) ? {itemId:text(item.id)!} : {})};
}
function stamp(state: ReduceState, row: RuntimeItem, params: Record<string,unknown>): RuntimeItem {
  const previous = state.items[row.id];
  row.seq = previous?.seq ?? ++state.seq;
  const ms = params.startedAtMs ?? params.completedAtMs;
  if (previous?.timestamp) row.timestamp = previous.timestamp;
  else if (typeof ms === "number" && Number.isFinite(ms)) row.timestamp = new Date(ms).toISOString();
  const turnId = text(params.turnId) ?? text(object(params.turn).id);
  if (turnId && !row.toolFlowId) row.toolFlowId = turnId;
  if (row.toolKind === "agent" && row.toolName === "agent_activity") {
    row.toolInput = json({...object(row.toolInput), agent_binding_nonce: state.bindingNonce, agent_runtime_epoch: state.epoch});
  }
  state.items[row.id] = row;
  return row;
}
const MAX_STREAMED_TOOL_OUTPUT = 64 * 1024;
const TERMINAL_ITEM_STATUSES = new Set(["completed", "failed", "interrupted", "abandoned"]);

function isClosedToolItem(previous: RuntimeItem | undefined): boolean {
  if (!previous || previous.type !== "tool_call") return false;
  return previous.toolCompletedAtMs !== undefined
    || previous.toolStatus === "completed"
    || previous.toolStatus === "failed"
    || previous.toolStatus === "abandoned";
}

function appendBoundedOutput(previous: string | undefined, delta: string): string {
  const combined = (previous ?? "") + delta;
  return combined.length > MAX_STREAMED_TOOL_OUTPUT ? combined.slice(-MAX_STREAMED_TOOL_OUTPUT) : combined;
}

function mapItem(state: ReduceState, method: string, params: Record<string,unknown>): ChatMsg | undefined {
  const raw = object(params.item);
  const id = text(raw.id) ?? text(params.itemId);
  if (!id) return undefined;
  const previous = state.items[id];
  if (method === "item/started" || method === "item/completed") {
    if (method === "item/started" && previous?.type === "tool_call" && TERMINAL_ITEM_STATUSES.has(String(previous.toolStatus))) {
      return undefined;
    }
    if (method === "item/started") markOpen(state,id); else markClosed(state,id);
    const row = runtimeItem(raw,state.seq + 1,previous);
    return row ? stamp(state,stampToolLifecycle(row,previous,method,params),params) : undefined;
  }
  const delta = text(params.delta) ?? text(params.message);
  if (!delta || !canExtend(state,id) || isClosedToolItem(previous)) return undefined;
  const row: ChatMsg = {...previous};
  switch (method) {
    case "item/agentMessage/delta": case "item/plan/delta": row.type = "assistant"; row.content += delta; break;
    case "item/reasoning/textDelta": case "item/reasoning/summaryTextDelta": row.type = "thinking"; row.collapsed = true; row.content += delta; break;
    case "item/commandExecution/outputDelta": case "item/fileChange/outputDelta":
      row.type = "tool_call"; row.toolKind = previous?.toolKind ?? (method === "item/commandExecution/outputDelta" ? "command" : "edit");
      row.toolId = id; row.toolResult = appendBoundedOutput(row.toolResult, delta); break;
    case "item/mcpToolCall/progress": row.type = "tool_call"; row.toolKind = "generic"; row.toolId = id; row.toolDetail = delta; break;
    default: return undefined;
  }
  return stamp(state,stampToolLifecycle(row,previous,method,params),params);
}

function turnError(state: ReduceState, turnId: string, failure: unknown, willRetry: boolean, model?: string): RuntimeItem {
  const row = {id:`${turnId}:error`, seq:state.seq+1, type:"system"} as const;
  const refusal = willRetry ? undefined : modelRefusal(failure, model);
  if (refusal) return {...row, content:refusal.message, systemSubtype:"model_unavailable", toolInput:{model:refusal.model}};
  const error = runtimeError(failure,willRetry,state.rateLimitSnapshot);
  return {...row, content:error.message, systemSubtype:willRetry ? "provider_retry" : "api_error", toolInput:error.metadata};
}

export function runtimeReduce(ctx: RuntimeContext, raw: JsonValue, frames: readonly RuntimeFrame[]): RuntimeReduction {
  const state = initial(ctx,raw);
  const events: AgentEvent[] = [];
  for (const frame of frames) {
    const params = object(frame.params);
    if (frame.kind === "notification" && frame.method === "account/login/completed") {
      delete state.rateLimitSnapshot;
      events.push(loginCompleted(params)); continue;
    }
    if (frame.kind === "notification" && frame.method === "account/updated") {
      delete state.rateLimitSnapshot;
      if (ctx.threadId) events.push({kind:"controlsConfirmed",threadId:ctx.threadId,settings:{serviceTierAvailability:{}}});
      events.push(notificationAuth(params)); continue;
    }
    if (frame.kind === "notification" && frame.method === "thread/reverted") {
      if (ctx.threadId && params.threadId === ctx.threadId) events.push({kind:"threadReverted",threadId:ctx.threadId});
      continue;
    }
    state.parents ??= Object.fromEntries(ctx.threadParents.map(parent=>[parent.threadId,parent.parentThreadId]));
    if (frame.kind === "notification" && frame.method === "thread/started") {
      const thread=object(params.thread);const id=text(thread.id);
      const parent=text(object(object(object(thread.source).subAgent).thread_spawn).parent_thread_id);
      if (id && parent && (parent === ctx.threadId || Object.prototype.hasOwnProperty.call(state.parents,parent))) state.parents[id]=parent;
      continue;
    }
    if (frame.kind === "notification" && frame.method === AUTO_REVIEW && ctx.threadId && (params.threadId === ctx.threadId
      || typeof params.threadId === "string" && Object.prototype.hasOwnProperty.call(state.parents,params.threadId))) {
      const row = autoReviewRow(params,state.seq+1);
      if (row) events.push({kind:"chatItem",threadId:ctx.threadId,item:stamp(state,row,params.threadId === ctx.threadId ? params : {completedAtMs:params.completedAtMs,turnId:state.activeTurnId})});
      continue;
    }
    if (frame.kind === "notification" && params.threadId !== ctx.threadId && typeof params.threadId === "string" && Object.prototype.hasOwnProperty.call(state.parents,params.threadId) && frame.method !== "serverRequest/resolved") {
      if ((frame.method === "item/started" || frame.method === "item/completed") && ctx.threadId) {
        const edit = object(params.item), editId = text(edit.id);
        if (edit.type === "fileChange" && editId) {
          const edited = frame.method === "item/started" ? runtimeItem(edit,0) : undefined;
          if (edited) state.childEdits = rememberChildEdit(state.childEdits,editId,edited);
          else if (state.childEdits) delete state.childEdits[editId];
        }
        state.agents ??= {rows:Object.create(null),ordinal:0};
        const agents = reduceRuntimeAgents(state.agents,state.items,state.parents,params.threadId,params.item,state.seq+1);
        if (agents) for (const activity of agents) events.push({kind:"chatItem",threadId:ctx.threadId,item:stamp(state,activity,params)});
        else {
          const owner = recordAgentAction(state.agents,state.items,params.threadId,params.item,frame.method);
          if (owner) events.push({kind:"chatItem",threadId:ctx.threadId,item:stamp(state,owner,params)});
        }
      }
      const threadId=params.threadId;const turnId=text(object(params.turn).id) ?? text(params.turnId);
      if (!turnId) continue;
      state.childActive ??= {};state.childCompleted ??= [];
      if (frame.method === "turn/started" && !state.childCompleted.includes(`${threadId}:${turnId}`)) {
        state.childActive[threadId]=turnId;
        events.push({kind:"turnState",threadId,turnId,parentThreadId:state.parents[threadId],state:"working",...timing(params)});
      } else if (frame.method === "turn/completed" && !state.childCompleted.includes(`${threadId}:${turnId}`)) {
        state.childCompleted.push(`${threadId}:${turnId}`);
        if (state.childActive[threadId] && state.childActive[threadId] !== turnId) continue;
        delete state.childActive[threadId];
        const outcome = turnOutcome(params.turn);
        events.push({kind:"turnState",threadId,turnId,parentThreadId:state.parents[threadId],state:"idle",...(outcome ? {detail:outcome} : {}),...timing(params)});
      }
      continue;
    }
    if (frame.kind === "notification" && frame.method === "skills/changed") {
      if (ctx.threadId) events.push({kind:"commandsChanged",threadId:ctx.threadId});
      continue;
    }
    if (frame.kind === "notification" && frame.method === MCP_SIGN_IN_COMPLETED) {
      const row = ctx.threadId && (params.threadId ?? ctx.threadId) === ctx.threadId ? mcpSignInRow(params,state.seq+1) : undefined;
      if (row) events.push({kind:"chatItem",threadId:ctx.threadId!,item:stamp(state,row,{})});
      continue;
    }
    if (frame.kind === "notification" && frame.method === MCP_STARTUP_STATUS) {
      const own = !params.threadId || !ctx.threadId || params.threadId === ctx.threadId;
      if (own) {
        const mcp = state.mcpStartup ??= {starting:[],failed:[],told:false};
        if (hasRestoredHistory(ctx)) {
          mcp.told = true;
          mcp.starting = [];
          mcp.failed = [];
        } else if (!mcp.told) {
          const update = parseMcpStartupUpdate(params);
          if (update?.status === "starting") {
            if (!mcp.starting.includes(update.name) && !mcp.failed.some(item => item.name === update.name) && mcp.starting.length < 64) {
              mcp.starting.push(update.name);
            }
          } else if (update?.status === "settled") {
            mcp.starting = mcp.starting.filter(name => name !== update.name);
          } else if (update?.status === "failed") {
            mcp.starting = mcp.starting.filter(name => name !== update.name);
            if (!mcp.failed.some(item => item.name === update.name) && mcp.failed.length < 64) {
              mcp.failed.push(update.failure);
            }
          }
        }
      }
      continue;
    }
    if (frame.kind === "notification" && SETUP_WARNINGS.includes(frame.method)) {
      if (hasRestoredHistory(ctx)) {
        if (state.configWarnings) state.configWarnings.pending = [];
        continue;
      }
      const own = !params.threadId || !ctx.threadId || params.threadId === ctx.threadId;
      const entry = own ? setupWarning(frame.method,params) : undefined;
      const held = state.configWarnings ??= {seen:[],pending:[]};
      if (entry) {
        const hash = setupWarningHash(entry.key);
        if (!held.seen.includes(hash) && held.seen.length < 64) {
          held.seen.push(hash);
          if (held.pending.length < 16) held.pending.push({hash,words:entry.words});
        }
      }
      if (ctx.threadId && state.activeTurnId) events.push(...heldWarnings(state,ctx,ctx.threadId));
      continue;
    }
    if (frame.kind === "notification" && frame.method === "account/rateLimits/updated") {
      const limits = object(params.rateLimits);
      if (isSideLimit(limits)) {
        events.push(...sideLimitEvents(limits,state.rateLimitSnapshot));
        continue;
      }
      state.rateLimitSnapshot = {...state.rateLimitSnapshot,...limits};
      events.push(...rateLimitEvents(state.rateLimitSnapshot,params.rateLimitResetCredits));
      continue;
    }
    const descendant = typeof params.threadId === "string" && ctx.threadParents.some(parent => parent.threadId === params.threadId);
    if (ctx.threadId && (params.threadId === ctx.threadId || descendant) && frame.kind === "request") {
      if (!(serverRequestMethods as readonly string[]).includes(frame.method)) continue;
      const itemId = frame.method === "item/fileChange/requestApproval" ? text(params.itemId) : undefined;
      const edited = itemId ? state.items[itemId] ?? state.childEdits?.[itemId] : undefined;
      const prompt = runtimePrompt(frame.method,params,frame.requestId,edited);
      const turnId = descendant ? ctx.activeTurnId : text(params.turnId);
      const detail = requestDetail(frame.method);
      const elicitation = runtimeElicitation(frame.method,params);
      if (prompt) {
        events.push({
          kind:"prompt",threadId:ctx.threadId,requestId:frame.requestId,prompt,...(elicitation ? {elicitation} : {}),
          ...(list(edited?.fileDiffs).length ? {fileDiffs:list(json(edited!.fileDiffs)) as JsonValue[]} : {}),
          ...(detail === "awaitingApproval" ? {permission:{action:"other",options:[]}} : {}),
        },{kind:"turnState",threadId:ctx.threadId,state:"needs_input",detail,...(turnId ? {turnId} : {})});
      }
      continue;
    }
    if (ctx.threadId && descendant && frame.kind === "notification" && frame.method === "serverRequest/resolved") {
      if (typeof params.requestId === "string" || typeof params.requestId === "number") events.push({kind:"promptResolved",threadId:ctx.threadId,requestId:params.requestId});
      continue;
    }
    if (!ctx.threadId || params.threadId !== ctx.threadId) continue;
    const threadId = ctx.threadId;
    const turnId = text(params.turnId) ?? text(object(params.turn).id);
    if (turnId && state.abandoned?.includes(turnId)) continue;
    switch (frame.method) {
      case "turn/started": {
        if (!turnId || state.completed.includes(turnId)) break;
        const rootTurnId = subTurnRoot(state,ctx,params,turnId);
        if (rootTurnId) {
          if (!state.completed.includes(rootTurnId) && (rootTurnId === state.activeTurnId || rootTurnId === ctx.activeTurnId)) {
            state.reviewInnerTurnId = turnId;
            events.push({kind:"controlTurn",threadId,turnId:rootTurnId,controlTurnId:turnId});
          }
          break;
        }
        events.push(...abandonOpenTurn(state,threadId,turnId));
        if (state.reviewModeTurnId && state.reviewModeTurnId !== turnId) delete state.reviewModeTurnId;
        delete state.reviewInnerTurnId;
        state.activeTurnId = turnId;
        delete state.compacting;
        const settings = codexReportedSettings({...params,...object(params.turn)},ctx.settings);
        if (Object.keys(settings).length) events.push({kind:"controlsConfirmed",threadId,settings});
        events.push({kind:"turnState",threadId,turnId,state:"working",...timing(params)});
        events.push(...heldWarnings(state,ctx,threadId));
        if (state.completed.length > 0 || (state.abandoned?.length ?? 0) > 0) events.push(...flushMcpStartup(state,ctx,threadId,true));
        break;
      }
      case "turn/completed": {
        if (!turnId || state.completed.includes(turnId)) break;
        const rootTurnId = subTurnRoot(state,ctx,params,turnId);
        if (rootTurnId) {
          if (state.reviewInnerTurnId === turnId) {
            delete state.reviewInnerTurnId;
            if (!state.completed.includes(rootTurnId) && (rootTurnId === state.activeTurnId || rootTurnId === ctx.activeTurnId)) {
              events.push({kind:"controlTurn",threadId,turnId:rootTurnId});
            }
          }
          break;
        }
        state.completed.push(turnId);
        if (state.activeTurnId && state.activeTurnId !== turnId) break;
        events.push(...interruptPendingCalls(state,threadId,turnId));
        const found = state.review?.turnId === turnId ? missingFindings(state) : undefined;
        if (found) events.push({kind:"chatItem",threadId,item:stamp(state,found,{...params,turnId})});
        delete state.review;
        delete state.reviewModeTurnId;
        delete state.reviewInnerTurnId;
        delete state.activeTurnId;
        delete state.compacting;
        const failure = outputLimit(params.turn) ? object(params.turn) : object(object(params.turn).error);
        if (Object.keys(failure).length) {
          events.push({kind:"chatItem",threadId,item:stamp(state,turnError(state,turnId,failure,false,ctx.settings.model),params)});
        }
        const outcome = turnOutcome(params.turn);
        events.push(...flushMcpStartup(state,ctx,threadId,true));
        events.push({kind:"turnState",threadId,turnId,state:"idle",...(outcome ? {detail:outcome} : {}),...timing(params)}); break;
      }
      case "thread/status/changed": {
        const status = threadStatus(params.status);
        if (!status) break;
        if (status.state === "working" && !state.activeTurnId) break;
        if (status.state === "idle" && state.activeTurnId && !pendingStatus(state,threadId)) break;
        if (status.state === "idle") delete state.compacting;
        events.push((status.state !== "needs_input" && pendingStatus(state,threadId))
          || {kind:"turnState",threadId,...withDetail(status,!!state.compacting),...(state.activeTurnId && status.state !== "idle" ? {turnId:state.activeTurnId} : {})});
        break;
      }
      case "item/fileChange/patchUpdated": {
        const id = text(params.itemId);
        if (!id || !Array.isArray(params.changes) || !canExtend(state,id)) break;
        const previous = state.items[id];
        const row = runtimeItem({id,type:"fileChange",changes:params.changes,status:"inProgress"},state.seq+1,previous);
        if (!row) break;
        markOpen(state,id);
        if (previous?.toolResult !== undefined) row.toolResult = previous.toolResult;
        events.push({kind:"chatItem",threadId,item:stamp(state,row,params)}); break;
      }
      case "thread/tokenUsage/updated": {
        const mapped = usage(params); if (mapped) events.push({kind:"usage",threadId,usage:mapped}); break;
      }
      case "thread/settings/updated": {
        const settings = codexReportedSettings(params,ctx.settings);
        if (Object.keys(settings).length) events.push({kind:"controlsConfirmed",threadId,settings});
        break;
      }
      case "serverRequest/resolved":
        if (typeof params.requestId === "string" || typeof params.requestId === "number") events.push({kind:"promptResolved",threadId,requestId:params.requestId}); break;
      case "model/rerouted": {
        const model = text(params.toModel);
        if (model) {
          events.push({kind:"controlsConfirmed",threadId,settings:{model}});
          events.push({kind:"chatItem",threadId,item:stamp(state,{id:`${turnId ?? "thread"}:model-rerouted`,seq:state.seq+1,type:"system",content:rerouteWords(params),systemSubtype:"runtime_warning"},params)});
        }
        break;
      }
      case "thread/goal/cleared":
        events.push({kind:"chatItem",threadId,item:stamp(state,{id:"thread:goal",seq:state.seq+1,type:"custom",content:"",sessionIntent:{}},params)}); break;
      case "turn/diff/updated": {
        const diff = text(params.diff);
        if (diff && turnId) events.push({kind:"chatItem",threadId,item:stamp(state,{id:`${turnId}:diff`,seq:state.seq+1,type:"tool_call",content:"",toolKind:"edit",toolName:"turn_diff",toolResult:diff,collapsed:true},params)});
        break;
      }
      case "thread/goal/updated": {
        const goal = text(object(params.goal).objective);
        if (goal) events.push({kind:"chatItem",threadId,item:stamp(state,{id:"thread:goal",seq:state.seq+1,type:"custom",content:"",sessionIntent:goalIntent(params.goal) ?? {goal}},params)});
        break;
      }
      case "turn/plan/updated": {
        const row = runtimeItem({id:`${turnId}:plan`,type:"planUpdate",plan:params.plan,explanation:params.explanation},state.seq+1);
        if (row) events.push({kind:"chatItem",threadId,item:stamp(state,row,params)}); break;
      }
      case "thread/compacted": {
        if (newCompaction(state,turnId,-1))
          events.push({kind:"contextCompacted",threadId,itemId:`${turnId ?? "thread"}:compacted:${++state.compactions!.older}`});
        break;
      }
      case "hook/completed": {
        const row = hookWarningRow(params,state.seq+1);
        if (row) events.push({kind:"chatItem",threadId,item:stamp(state,row,params)});
        break;
      }
      case SIGN_IN_STARTED:
      case SIGN_IN_COMPLETED: {
        events.push({kind:"chatItem",threadId,item:stamp(state,signInRow(frame.method,params,turnId,state.seq+1),params)});
        break;
      }
      case AUTO_WARNING: {
        const warned = turnId ?? state.activeTurnId;
        const row = autoWarningRow(params,warned,state.seq+1);
        if (row) events.push({kind:"chatItem",threadId,item:stamp(state,row,{...params,turnId:warned})});
        break;
      }
      case "error": {
        const errorTurn = turnId ?? state.activeTurnId;
        if (errorTurn) {
          events.push({kind:"chatItem",threadId,item:stamp(state,turnError(state,errorTurn,params.error,params.willRetry === true,ctx.settings.model),params)});
        } else if (params.willRetry !== true) {
          events.push({kind:"chatItem",threadId,item:stamp(state,turnError(state,`thread-error-${state.seq+1}`,params.error,false,ctx.settings.model),params)});
        }
        break;
      }
      default: {
        let row:ChatMsg | undefined;
        const rawItem = object(params.item);
        if (frame.method === "item/started" || frame.method === "item/completed") {
          state.agents ??= {rows:Object.create(null),ordinal:0};
          const agents = reduceRuntimeAgents(state.agents,state.items,state.parents!,threadId,rawItem,state.seq+1);
          if (agents) {
            const owners = new Set(Object.values(state.agents.rows));
            for (const activity of agents) {
              events.push({kind:"chatItem",threadId,item:stamp(state,activity,params)});
              if (frame.method === "item/completed") markClosed(state,activity.id);
              else if (!owners.has(activity.id)) markOpen(state,activity.id);
            }
            continue;
          }
        }
        if (frame.method === "item/completed" && rawItem.type === "agentMessage" && rawItem.delivery === "async" && list(rawItem.questions).length) {
          const itemId = text(rawItem.id);
          state.questions ??= [];
          if (itemId && !state.questions.includes(itemId)) {
            state.questions.push(itemId);
            const said = text(rawItem.text)?.trim() ? mapItem(state,frame.method,{...params,item:{...rawItem,questions:[]}}) : undefined;
            if (said) events.push({kind:"chatItem",threadId,item:said});
            markClosed(state,itemId);
            events.push({kind:"question",threadId,itemId,questions:runtimeQuestions(rawItem.questions),response:"message"});
          }
          continue;
        }
        // A review opens with this item, because Codex may not announce its turn.
        if (rawItem.type === "enteredReviewMode" && turnId && !state.completed.includes(turnId)) {
          state.reviewModeTurnId = turnId;
          if (!state.activeTurnId) {
            state.activeTurnId = turnId;
            events.push({kind:"turnState",threadId,turnId,state:"working"});
          }
        }
        if (rawItem.type === "exitedReviewMode" && turnId && state.reviewModeTurnId === turnId) {
          delete state.reviewModeTurnId;
          if (state.reviewInnerTurnId) {
            delete state.reviewInnerTurnId;
            events.push({kind:"controlTurn",threadId,turnId});
          }
        }
        // Inline review forwards the reviewer's internal prompt and empty placeholder message before exiting review mode.
        if (turnId && state.reviewModeTurnId === turnId && (frame.method === "item/started" || frame.method === "item/completed")
          && (rawItem.type === "userMessage" && !text(rawItem.clientId)
            || frame.method === "item/started" && rawItem.type === "agentMessage" && !text(rawItem.text))) {
          continue;
        }
        // Codex repeats the findings as its own message; they are shown from here only when it does not.
        if (frame.method === "item/completed" && turnId) {
          const found = findingsRow(rawItem,0);
          if (found) state.review = {turnId,id:String(rawItem.id),findings:found.content.slice(0,FINDINGS_CAP)};
          else if (state.review?.turnId === turnId && !missingFindings(state,saidStart(rawItem))) delete state.review;
        }
        const compactionId = rawItem.type === "contextCompaction" ? text(rawItem.id) : undefined;
        if (compactionId && frame.method === "item/started" && state.activeTurnId && (!turnId || turnId === state.activeTurnId)) {
          if (state.compacting === compactionId || state.compacted.includes(compactionId)) continue;
          state.compacting = compactionId;
          events.push({kind:"turnState",threadId,state:"working",detail:"compacting",...(turnId ? {turnId} : {})});
          continue;
        }
        if (compactionId && frame.method === "item/completed" && state.compacting === compactionId) {
          delete state.compacting;
          if (turnId && state.activeTurnId === turnId) events.push({kind:"turnState",threadId,turnId,state:"working"});
        }
        const reasoningId = text(rawItem.id) ?? text(params.itemId);
        if (reasoningId && (rawItem.type === "reasoning" || frame.method.startsWith("item/reasoning/"))) {
          if (frame.method.startsWith("item/reasoning/") && !canExtend(state,reasoningId)) continue;
          state.reasoning ??= {};
          const parts = state.reasoning[reasoningId] ?? {summary:[],content:[]};
          state.reasoning[reasoningId] = parts;
          if (rawItem.type === "reasoning") {
            if (list(rawItem.summary).length) parts.summary = list(rawItem.summary).map(String);
            if (list(rawItem.content).length) parts.content = list(rawItem.content).map(String);
          } else if (frame.method === "item/reasoning/summaryPartAdded") {
            const index = Number(params.summaryIndex);
            if (Number.isSafeInteger(index) && index >= 0 && index < 1024) parts.summary[index] ??= "";
            continue;
          } else {
            const stream = frame.method === "item/reasoning/summaryTextDelta" ? "summary" : "content";
            const index = Number(params.summaryIndex ?? params.contentIndex ?? 0);
            if (Number.isSafeInteger(index) && index >= 0 && index < 1024) parts[stream][index] = (parts[stream][index] ?? "") + String(params.delta ?? "");
          }
          row = stamp(state,{id:reasoningId,seq:state.seq+1,type:"thinking",content:parts.summary.filter(Boolean).join("\n") || parts.content.join("\n"),collapsed:true},params);
          if (frame.method === "item/completed") markClosed(state,reasoningId); else markOpen(state,reasoningId);
        } else row = mapItem(state,frame.method,params);
        if (row) {
          events.push({kind:"chatItem",threadId,item:row});
          if (row.type === "tool_call" && state.activeTurnId && (!turnId || turnId === state.activeTurnId)) events.push({kind:"turnState",threadId,...(state.activeTurnId ? {turnId:state.activeTurnId} : {}),state:"working",...{statusLine:runningCallStatus(state) ?? ""}});
        }
        if (frame.method === "item/completed" && !state.windowsStoreShellWarned) {
          const storeWarning = windowsStoreShellWarningRow(rawItem,threadId,state.seq+1,row?.toolResult);
          if (storeWarning) {
            state.windowsStoreShellWarned = true;
            events.push({kind:"chatItem",threadId,item:stamp(state,storeWarning,params)});
          }
        }
        if (frame.method === "item/started" || frame.method === "item/completed") {
          const evidence = sendEvidence(ctx,object(params.item),turnId);
          if (evidence?.kind === "sendEvidence" && !state.evidenced.includes(evidence.sendId)) {
            state.evidenced.push(evidence.sendId); events.push(evidence);
          }
          const item = object(params.item); const id = text(item.id);
          if (frame.method === "item/completed" && item.type === "contextCompaction" && id && !state.compacted.includes(id)) {
            state.compacted.push(id);
            if (newCompaction(state,turnId,1)) events.push({kind:"contextCompacted",threadId,itemId:id});
          }
        }
      }
    }
  }
  if (ctx.threadId && state.activeTurnId) events.push(...flushMcpStartup(state,ctx,ctx.threadId,false));
  compactState(state);
  return budgetReduction(state,events);
}

/** Resumed chats with prior history suppress startup warnings so old rows never append below newer turns. */
function hasRestoredHistory(ctx: RuntimeContext): boolean {
  return (ctx.restoredRowOrdinal ?? 0) > 0;
}

function flushMcpStartup(state: ReduceState, ctx: RuntimeContext, threadId: string, force: boolean): AgentEvent[] {
  const mcp = state.mcpStartup;
  if (!mcp || mcp.told || !mcp.failed.length) return [];
  if (hasRestoredHistory(ctx)) {
    mcp.told = true;
    mcp.starting = [];
    mcp.failed = [];
    return [];
  }
  if (!force && mcp.starting.length > 0) return [];
  mcp.told = true;
  mcp.starting = [];
  const row = mcpStartupWarningRow(threadId,mcp.failed.splice(0),state.seq+1);
  return row ? [{kind:"chatItem",threadId,item:stamp(state,row,{})}] : [];
}

function heldWarnings(state: ReduceState, ctx: RuntimeContext, threadId: string): AgentEvent[] {
  const held = state.configWarnings, events: AgentEvent[] = [];
  if (!held || !held.pending.length) return events;
  if (hasRestoredHistory(ctx)) {
    held.pending = [];
    return events;
  }
  for (const entry of held.pending.splice(0))
    events.push({kind:"chatItem",threadId,item:stamp(state,setupWarningRow(threadId,entry.hash,entry.words,state.seq+1),{})});
  return events;
}

/** Older Codex tells one compaction twice, in either order: as an item and as a notification without an id. */
function newCompaction(state: ReduceState, turnId: string | undefined, form: 1 | -1): boolean {
  const seen = state.compactions ??= {unpaired:0,older:0};
  if (turnId && seen.turnId && seen.turnId !== turnId) seen.unpaired = 0;
  if (turnId) seen.turnId = turnId;
  const twin = seen.unpaired * form < 0;
  seen.unpaired += form;
  return !twin;
}

function missingFindings(state: ReduceState, next?: string): RuntimeItem | undefined {
  return state.review && findingsRow({type:"exitedReviewMode",id:state.review.id,review:state.review.findings},state.seq+1,next);
}

function subTurnRoot(state: ReduceState, ctx: RuntimeContext, params: Record<string,unknown>, turnId: string): string | undefined {
  const rootTurnId = text(object(params.turn).rootTurnId);
  if (!rootTurnId || rootTurnId === turnId) return undefined;
  return rootTurnId === state.activeTurnId || rootTurnId === ctx.activeTurnId || state.completed.includes(rootTurnId)
    ? rootTurnId : undefined;
}

function pendingStatus(state: ReduceState, threadId: string): AgentEvent | undefined {
  const statusLine = runningCallStatus(state);
  return statusLine && state.activeTurnId ? {kind:"turnState",threadId,turnId:state.activeTurnId,state:"working",...{statusLine}} : undefined;
}
