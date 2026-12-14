import type { ChatMsg, JsonValue, OperationResult, RuntimeContext } from "@codeterm/plugin-sdk";
import { list, object, text } from "./runtimeProtocol";
import { oneLine } from "./plainText";
import { withoutSecrets } from "./redact";

export const MCP_SIGN_IN_COMPLETED = "mcpServer/oauthLogin/completed";
const MAX_SERVERS = 64;

type Call = {method:string;params:JsonValue;stage:{stage:string;serverName?:string;signInUrl?:string}};
type Server = Extract<OperationResult,{kind:"mcpServers"}>["servers"][number] & {canSignIn?:boolean;signInUrl?:string};
type Status = Server["status"];

const RUNTIME_STATUS: Record<string,Status> = {
  connected:"connected",starting:"pending",notStarted:"pending",authenticationRequired:"needs-auth",
  failed:"failed",cancelled:"failed",disabled:"disabled",
};

function listCall(threadId: string, stage: Omit<Call["stage"],"stage"> = {}): Call {
  return {method:"mcpServerStatus/list",params:{threadId,limit:MAX_SERVERS,detail:"toolsAndAuthOnly"},stage:{stage:"mcpList",...stage}};
}

export function mcpCall(threadId: string, value: unknown): Call | undefined {
  const request = object(value);
  if (request.action === "status") return listCall(threadId);
  if (request.action === "reload") return {method:"config/mcpServer/reload",params:null,stage:{stage:"mcpReload"}};
  const serverName = text(request.serverName);
  return request.action === "signIn" && serverName
    ? {method:"mcpServer/oauth/login",params:{name:serverName,threadId},stage:{stage:"mcpSignIn",serverName}} : undefined;
}

/** The list that follows a reload or a sign-in request; undefined once the list itself has arrived. */
export function mcpNextCall(threadId: string, state: Record<string,unknown>, value: Record<string,unknown>): Call | undefined {
  if (state.stage === "mcpReload") return listCall(threadId);
  const serverName = text(state.serverName), url = text(value.authorizationUrl);
  return state.stage === "mcpSignIn" ? listCall(threadId,serverName && url ? {serverName,signInUrl:url} : {}) : undefined;
}

const SIGN_IN_PAGE = /^(?:https:\/\/[^\s/?#@\\]+|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?)(?:[/?#]\S*)?$/i;

/** The words of a failure; a long one loses its cut last word, which could be half of a key. */
export function mcpReason(value: unknown): string {
  const words = text(value) ?? "";
  return oneLine(withoutSecrets(words.length > 4000 ? words.slice(0,4000).replace(/\S*$/,"") : words),240);
}

function serverInfo(value: unknown): {name:string;version?:string} | undefined {
  const info = object(value), name = text(info.name), version = text(info.version);
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(name)) return undefined;
  return {name,...(version && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/.test(version) ? {version} : {})};
}

function server(value: unknown): Server | undefined {
  const item = object(value), name = text(item.name);
  if (!name || name !== name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) return undefined;
  const remote = Boolean(text(item.httpOrigin) ?? text(item.httpUrl));
  const signedOut = remote && item.authStatus === "notLoggedIn";
  const tools = Object.keys(object(item.tools)).length;
  const reported = RUNTIME_STATUS[String(item.runtimeStatus)];
  const status: Status = reported === "disabled" || reported === "connected" ? reported
    : signedOut ? "needs-auth" : reported ?? (text(item.toolsError) ? "failed" : "unknown");
  const reason = status === "failed" ? mcpReason(item.toolsError) || "Connection failed" : undefined;
  const info = serverInfo(item.serverInfo);
  return {
    name,status,transport:remote ? "http" : "stdio",...(text(item.pluginId) ? {scope:"plugin"} : {}),...(info ? {serverInfo:info} : {}),
    ...(status === "connected" || tools ? {toolCount:Math.min(tools,1024)} : {}),...(reason ? {error:reason} : {}),
    canReconnect:false,canToggle:false,...(remote && status === "needs-auth" ? {canSignIn:true} : {}),
  };
}

export function mcpResult(ctx: RuntimeContext, threadId: string, state: Record<string,unknown>, value: Record<string,unknown>): OperationResult {
  const servers = new Map<string,Server>();
  for (const item of list(value.data)) {
    const entry = server(item);
    if (entry && !servers.has(entry.name) && servers.size < MAX_SERVERS) servers.set(entry.name,entry);
  }
  const url = text(state.signInUrl), target = servers.get(text(state.serverName) ?? "");
  const page = url && url.length <= 8192 ? SIGN_IN_PAGE.exec(url) : null;
  if (target && page && Number(page[1] ?? 0) <= 65535) target.signInUrl = url;
  return {kind:"mcpServers",threadId,available:true,servers:[...servers.values()],generation:Math.max(1,ctx.epoch)};
}

export function mcpSignInRow(params: Record<string,unknown>, seq: number): (ChatMsg & {id:string}) | undefined {
  const name = oneLine(params.name,128);
  if (!name) return undefined;
  const why = mcpReason(params.error);
  return {id:`mcp-sign-in:${text(params.loginId) ?? `${name}:${seq}`}`,seq,type:"system",systemSubtype:"runtime_warning",content:params.success === true
    ? `Signed in to ${name}. Codex can use its tools now.`
    // A newer attempt may have worked meanwhile, so this speaks of one attempt only.
    : `One sign-in to ${name} did not finish${why ? `: ${why}` : ""}. If ${name} still needs it, open MCP servers in the tab menu and choose Sign in.`};
}
