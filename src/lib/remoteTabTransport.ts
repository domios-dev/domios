import type { ApiConfig } from "./types";
import { childHistorySuffix, currentChildAuthority, type ChildTranscriptAuthority } from "./childTranscript";
import type { MultiplexerState } from "./types";
import { backgroundProcessesSuffix, providerBackgroundOutputSuffix, type BackgroundProcessAuthority, type ProviderBackgroundWorkTarget } from "./backgroundProcesses";
import { daemonAuthToken, daemonHttpBase, isPromptNotOnScreenResponse } from "./webApi";

export interface RemoteTransportCall {
  ordinaryTabId: string;
  peerId: string;
  remoteTabId: string;
  method: string;
  suffix: string;
  body: unknown;
  select?: (value: unknown) => unknown;
}

export interface RemoteTabIdentity {
  ordinaryTabId: string;
  peerId: string;
  remoteTabId: string;
}

export type TabTarget =
  | { kind: "local" }
  | { kind: "remote"; ordinaryTabId: string; peerId: string }
  | { kind: "invalid-remote"; value: string };

const readOffsets = new Map<string, number>();
let apiConfig: ApiConfig | undefined;
const credentialListeners = new Set<() => void>();
let credentials: string | null = null;

/** Streams authenticate with the daemon token from config, which is null in the
 *  pre-load default; the 401 that darkens a channel only revives on a signal. */
export function onRemoteTransportCredentials(listener: () => void): () => void {
  credentialListeners.add(listener);
  return () => {
    credentialListeners.delete(listener);
  };
}

function credentialsOf(api: ApiConfig | undefined): string {
  return `${api?.host ?? ""}:${api?.port ?? ""}:${api?.token ?? ""}`;
}

export function configureRemoteTabTransport(api: ApiConfig | undefined): void {
  apiConfig = api;
  const next = credentialsOf(api);
  if (next === credentials) return;
  credentials = next;
  for (const listener of credentialListeners) listener();
}

export function remoteTabTransportHttp(): { base: string; token: string } {
  return { base: daemonHttpBase(apiConfig), token: daemonAuthToken(apiConfig) };
}

export function parseCompositeTabId(value: unknown): RemoteTabIdentity | null {
  if (typeof value !== "string" || !value.startsWith("mesh:")) return null;
  const slash = value.indexOf("/", 5);
  if (slash < 6 || slash === value.length - 1 || value.indexOf("/", slash + 1) >= 0) return null;
  if (/[?&#\s]/.test(value)) return null;
  return {
    ordinaryTabId: value,
    peerId: value.slice(5, slash),
    remoteTabId: value.slice(slash + 1),
  };
}

export function classifyTabTarget(value: unknown): TabTarget {
  if (typeof value !== "string" || !value.startsWith("mesh:")) return { kind: "local" };
  const parsed = parseCompositeTabId(value);
  return parsed ? { kind: "remote", ...parsed } : { kind: "invalid-remote", value };
}

export function remoteTransportCall(command: string, args: Record<string, unknown> = {}): RemoteTransportCall | null {
  const identity = parseCompositeTabId(args.tabId ?? args.tab_id ?? args.ptyId ?? args.pty_id);
  if (!identity) return null;
  const call = (method: string, suffix: string, body: unknown = null, select?: (value: unknown) => unknown): RemoteTransportCall => ({
    ...identity, method, suffix, body, select,
  });
  switch (command) {
    case "agent_runtime_child_authority": return call("GET", "/runtime-authority", null, value => currentChildAuthority((value as MultiplexerState).tabs[identity.remoteTabId]));
    case "agent_runtime_child_history": return call("GET", childHistorySuffix(String(args.threadId), args.request as ChildTranscriptAuthority & {cursor?:string}));
    case "agent_runtime_background_processes": return call("GET", backgroundProcessesSuffix(args.request as BackgroundProcessAuthority));
    case "agent_runtime_stop_background_process": return call("POST", "/agent/runtime/background-processes", args.request);
    case "agent_provider_background_output": return call("GET", providerBackgroundOutputSuffix(args.request as ProviderBackgroundWorkTarget));
    case "agent_provider_ask_stop_background_work": return call("POST", "/agent/background-work", args.request);
    case "agent_runtime_answer_question": return call("POST", `/agent/runtime/questions/${encodeURIComponent(String(args.itemId))}/answer`, { answers: args.answers });
    case "agent_runtime_goal": return call("POST", "/agent/runtime/goal", args.request);
    case "agent_runtime_thread_history": return call("POST", "/agent/runtime/thread-history", args.request);
    case "agent_runtime_reset_credits": return call("POST", "/agent/runtime/reset-credits", args.request);
    case "agent_runtime_controls": return call("POST", "/agent/runtime/controls", args.request);
    case "agent_runtime_host_approvals": return call("POST", "/agent/runtime/host-approvals", args.request);
    case "agent_runtime_login": return call("POST", "/agent/runtime/login", args.request);
    case "agent_runtime_retry": return call("POST", "/agent/runtime/retry");
    case "read_local_preview_file": return call("POST", "/preview/read", { path: args.path, kind: args.kind, ...(typeof args.canvas === "string" ? { canvas: args.canvas } : {}) });
    case "read_html_preview_file": return call("POST", "/preview/read", { path: args.path, kind: "page", ...(typeof args.canvas === "string" ? { canvas: args.canvas } : {}) }, (value) => (value as { data: string }).data);
    case "check_local_preview_files": return call("POST", "/preview/check", { paths: args.paths });
    case "tab_todo_list": return call("GET", "/todos");
    case "tab_todo_review": return call("POST", "/todos/review", args.request);
    case "wake_tab": return call("POST", "/wake");
    case "sleep_tab": return call("POST", "/sleep");
    case "mux_close_tab": return call("POST", args.force === true ? "/close?force=true" : "/close", { as_owner: true });
    case "mux_rename_tab": return call("POST", "/rename", { title: args.title ?? args.name });
    case "mux_set_focused_tab": return call("POST", "/select");
    case "mux_rerun_restored_shell": return call("POST", "/rerun-restored-shell");
    case "get_tab_history_raw":
    case "get_tab_output": return call("GET", "/output", null, (value) => (value as { text?: string; output?: string })?.text ?? (value as { output?: string })?.output ?? "");
    case "get_tab_text": return call("GET", `/text?formatted=${args.formatted === true}`, null, (value) => (value as { text?: string })?.text ?? "");
    case "write_pty_string": return call("POST", "/pty/write", { data: args.data, raw: args.raw !== false });
    case "interrupt_agent": return args.tabId ? call("POST", "/stop") : call("POST", "/pty/write", { data: "\u001b", raw: true });
    case "resize_pty": return call("POST", "/pty/resize", { cols: args.cols, rows: args.rows, client_id: args.clientId });
    case "claim_resize_owner": return call("POST", "/pty/claim-resize", {
      pty_id: args.ptyId, client_id: args.clientId, cols: args.cols, rows: args.rows, force: args.force === true,
    }, (value) => {
      const result = value as { owner?: Record<string, unknown> };
      return {
        ...result,
        owner: result.owner ? {
          ...result.owner,
          tab_id: identity.ordinaryTabId,
          pty_id: String(args.ptyId ?? identity.ordinaryTabId),
        } : result.owner,
      };
    });
    // The peer owns the tab's PTY: it reuses a live one or starts it there, never here.
    case "spawn_pty": return call("POST", "/pty/spawn", { cols: args.cols, rows: args.rows }, () => identity.ordinaryTabId);
    case "read_pty": {
      const offset = readOffsets.get(identity.ordinaryTabId) ?? 0;
      return call("GET", `/pty/read?offset=${offset}`, null, (value) => {
        const response = value as { data?: number[]; offset?: number };
        if (typeof response.offset === "number") readOffsets.set(identity.ordinaryTabId, response.offset);
        return response.data ?? [];
      });
    }
    case "chat_start": return call("POST", "/chat-raw/start", { subscriptionId: args.subscriptionId,
      ...(args.knownCut != null ? { known_cut: args.knownCut } : {}),
      ...(args.knownWindow != null ? { knownWindow: args.knownWindow } : {}),
      ...(args.followTail === false ? { followTail: false } : {}) });
    case "chat_stop": return call("POST", "/chat-raw/stop", { subscriptionId: args.subscriptionId });
    case "chat_resume": return call("POST", "/chat-raw/resume", { cursor: args.cursor });
    case "chat_backfill": return call("POST", "/chat-raw/backfill", { before_offset: args.beforeOffset, max_bytes: args.maxBytes, offset_kind: args.offsetKind });
    case "chat_page": return call("POST", "/chat-raw/page", { epoch: args.epoch, target: args.target });
    case "chat_history_page": return call("POST", "/chat-raw/history", { source: args.source, session_id: args.sessionId, before_offset: args.beforeOffset,
      ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}) });
    case "chat_send_text": return call("POST", "/chat-send", {
      text: args.text,
      client_token: args.clientToken,
      ...(args.expectedRecipient ? { expected_recipient: args.expectedRecipient } : {}),
    });
    case "chat_send_dismissals": return call("GET", "/chat-send/dismissals");
    case "chat_send_delete": return call("POST", "/chat-send/dismissals", args.dismissal);
    case "chat_send_status": return call("GET", "/chat-send");
    case "chat_send_queue": return call("GET", "/chat-send/queue");
    case "chat_send_queue_change": return call("POST", "/chat-send/queue", args.action);
    case "chat_send_admissions": return call("POST", "/chat-send/admissions", { clientTokens: args.clientTokens });
    case "shell_command_snapshot": return call("GET", "/shell-commands");
    case "delayed_send_list": return call("GET", "/delayed-messages");
    case "system_heartbeat_list": return call("GET", "/system-heartbeats");
    case "delayed_send_create": return call("POST", "/delayed-messages", {
      text: args.text,
      scheduledAtMs: args.scheduledAtMs,
    });
    case "mux_respond_prompt": return call("POST", "/prompt/respond", args, (value) =>
      isPromptNotOnScreenResponse(value) ? undefined : value,
    );
    case "mux_set_permission_auto_confirm": return call(
      "POST",
      "/permission-auto-confirm",
      { enabled: args.enabled === true },
      (value) => (value as { enabled?: boolean })?.enabled === true,
    );
    case "provider_switch_status": return call("GET", `/agent/switch-provider/${encodeURIComponent(String(args.operationId ?? ""))}?wait=${args.wait === true}`);
    case "provider_switch_sessions": return call("GET", `/agent/switch-provider/sessions?provider=${encodeURIComponent(String(args.providerId ?? ""))}${args.launchProfile ? `&profile=${encodeURIComponent(String(args.launchProfile))}` : ""}`);
    case "read_provider_history": return call("GET", `/agent/provider-history?file=${encodeURIComponent(String(args.file ?? ""))}`);
    case "switch_agent_provider": return call("POST", "/agent/switch-provider", { provider: args.providerId, model: args.model, launch_profile: args.launchProfile, reasoning_effort: args.reasoningEffort, resume_session_id: args.resumeSessionId, expect_latest: args.expectLatest === true, expected_source: args.expectedSource, force: args.force === true });
    case "restart_agent_tab": return call("POST", "/agent/restart", { fresh: args.fresh === true });
    case "switch_agent_model": return call("POST", "/agent/model", { model: args.model, reasoning_effort: args.reasoningEffort, runtime_mode: args.runtimeMode, ...(args.serviceTier !== undefined ? { service_tier: args.serviceTier } : {}), ...(args.restartResume === true ? { restart_resume: true } : {}), ...(args.cancel === true ? { cancel: true } : {}) });
    default: return null;
  }
}

export function hasCompositeTabArgument(args: Record<string, unknown> = {}): boolean {
  return classifyTabTarget(args.tabId ?? args.tab_id ?? args.ptyId ?? args.pty_id).kind !== "local";
}
