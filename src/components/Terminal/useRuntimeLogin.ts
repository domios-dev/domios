import {useEffect,useRef,useState} from "react";
import {invoke} from "../../lib/bridge";
import {nativeBridge} from "../../lib/nativeBridge";
import {parseCompositeTabId} from "../../lib/remoteTabTransport";
import type {AgentRuntimeState} from "../../lib/agentRuntimeState";
import {runtimeLoginErrorMessage} from "./runtimeLoginError";
import {loginAttemptKey, loginIdentityKey} from "./runtimeLoginIdentity";
import {focusTab} from "../../lib/generalAgent";
import {useMuxSelector} from "../../store/multiplexer/hooks";

export type CodeSubmissionUiState = {
  loginId: string;
  status: "submitted" | "accepted" | "completed" | "uncertain" | "refused";
  reason?: string;
};

export type RuntimeLoginReply = {
  login?: AgentRuntimeState["login"];
  state?: Partial<AgentRuntimeState>;
  authentication?: AgentRuntimeState["authentication"];
  apiKeyMethods?: AgentRuntimeState["apiKeyMethods"];
  loginBinding?: AgentRuntimeState["loginBinding"];
  loginIdentity?: AgentRuntimeState["loginIdentity"];
  codeSubmission?: AgentRuntimeState["codeSubmission"];
  outcome?: "accepted" | "completed" | "refused" | "uncertain";
  reason?: string;
};

const UNCERTAIN_CODE_REASON = "Sign-in code delivery is uncertain and was not replayed. Wait for sign-in to complete or cancel and start a new sign-in.";

function isProvenPreWriteRefusal(failure: unknown): boolean {
  if (typeof failure !== "object" || failure === null) return false;
  const record = failure as { bytesWritten?: unknown; status?: unknown; body?: unknown };
  if (record.bytesWritten === false) return true;
  if (typeof record.body === "string") {
    try {
      const parsed = JSON.parse(record.body) as { outcome?: unknown; error?: { bytes_written?: unknown } };
      if (parsed.outcome === "refused" || parsed.error?.bytes_written === false) return true;
    } catch { /* plain text refusal below */ }
  }
  return record.bytesWritten === undefined
    && typeof record.status === "number"
    && (record.status === 400 || record.status === 401 || record.status === 403 || record.status === 409);
}

function buildCodeBinding(tabId: string, providerId: string | undefined, state: AgentRuntimeState | undefined) {
  const remote = parseCompositeTabId(tabId);
  if (!state?.loginBinding && !remote) return undefined;
  const base = state?.loginBinding;
  if (!remote) return base;
  return {
    nonce: base?.nonce ?? "",
    epoch: base?.epoch ?? state?.epoch ?? 0,
    installationId: base?.installationId ?? remote.peerId,
    tabId: base?.tabId ?? remote.remoteTabId,
    ...(base?.providerId || providerId ? { providerId: base?.providerId ?? providerId } : {}),
    ...(base?.sessionId ? { sessionId: base.sessionId } : {}),
  };
}

export const LOGIN_REPLACE_TIMEOUT_MS = 3000;

async function replacementDeadline<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Sign-in could not restart. Start again.")), LOGIN_REPLACE_TIMEOUT_MS);
  });
  try { return await Promise.race([request, deadline]); }
  finally { clearTimeout(timer!); }
}

export function useRuntimeLogin(
  tabId:string, providerId?:string, state?:AgentRuntimeState,
  onResult?:(reply:RuntimeLoginReply)=>void, currentIdentity?:()=>string,
) {
  const workspaceId = useMuxSelector(snapshot => snapshot.workspaces?.find(workspace => workspace.tabs.includes(tabId))?.id ?? snapshot.tabs[tabId]?.workspace_id ?? null);
  const openTerminal = (terminal = state?.loginTerminalTabId) => {
    const remote = parseCompositeTabId(tabId);
    if (terminal) focusTab(remote ? `mesh:${remote.peerId}/${terminal}` : terminal, workspaceId);
  };
  const identity = loginIdentityKey(state);
  const attempt = loginAttemptKey(state);
  const [working,setWorking]=useState<{attempt:string;token:number}|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [codeState,setCodeState]=useState<CodeSubmissionUiState|null>(null);
  const gates=useRef(new Map<string,number>());
  const serial=useRef(0);
  const current=useRef(false);
  const latest=useRef({identity,attempt,currentIdentity});
  latest.current={identity,attempt,currentIdentity};
  const submitted=useRef(new Set<string>());
  useEffect(()=>{current.current=true;return ()=>{current.current=false;};},[]);
  useEffect(()=>{
    for(const key of gates.current.keys()) if(key!==attempt && key!==`control:${attempt}`)gates.current.delete(key);
  },[attempt]);
  useEffect(()=>{setError(null);},[state?.login?.loginId]);
  async function operate(request:{action?:string;method?:string;methodId?:string;apiKey?:string;account?:string;code?:string;ownerConfirmed?:boolean}, typedFor?:string) {
    const control=request.action==="cancel" || request.action==="replace";
    const isCode=request.action==="code";
    const isConfirmBilling=request.action==="confirm_billing";
    const loginId=state?.login?.loginId;
    const activeIdentity=()=>latest.current.currentIdentity?.() ?? latest.current.identity;
    if(request.apiKey && identity!==activeIdentity())return false;
    if(isCode && ((typedFor ?? identity)!==activeIdentity() || identity!==activeIdentity()))return false;
    if(isCode && loginId){
      const locked=state?.codeSubmission?.loginId===loginId
        && ["submitted","accepted","completed","uncertain"].includes(state.codeSubmission.status);
      const failedBeforeWrite=state?.codeSubmission?.loginId===loginId && state.codeSubmission.status==="failed" && state.login?.status==="pending";
      if((submitted.current.has(attempt) && !failedBeforeWrite) || locked)return false;
    }
    const key=control ? `control:${attempt}` : attempt;
    if(gates.current.has(key))return false;
    if(control)gates.current.delete(attempt);
    const token=++serial.current;
    gates.current.set(key,token);
    const owns=()=>current.current && gates.current.get(key)===token && activeIdentity()===identity;
    setWorking({attempt,token});setError(null);
    if(isCode && loginId){submitted.current.add(attempt);setCodeState({loginId,status:"submitted"});}
    try{
      const binding=(isCode || isConfirmBilling) ? buildCodeBinding(tabId,providerId,state) : state?.loginBinding;
      const call=invoke<RuntimeLoginReply>("agent_runtime_login",{tabId,request:{...request,...(providerId?{providerId}:{}),
        ...(binding?{binding}:{}),...(request.action && loginId?{loginId}:{})}});
      const result=await (control ? replacementDeadline(call) : call);
      if(owns() && isCode && loginId){
        const secret=request.code;
        const sanitize=(text?:string)=>text && secret?text.replaceAll(secret,"<redacted>"):text;
        if(result.outcome==="uncertain")setCodeState({loginId,status:"uncertain",reason:sanitize(result.reason) ?? UNCERTAIN_CODE_REASON});
        else if(result.outcome==="completed" || result.login?.status==="completed")setCodeState({loginId,status:"completed"});
        else if(result.outcome==="refused"){
          const reason=sanitize(result.reason) ?? "Sign-in code refused.";
          submitted.current.delete(attempt);setCodeState({loginId,status:"refused",reason});setError(reason);onResult?.(result);return false;
        }else setCodeState({loginId,status:"accepted"});
      }
      const accepted=owns();
      if(accepted)onResult?.(result);
      if(accepted && result.state?.loginTerminalTabId && (request.action === "terminal" || request.action === "replace"))openTerminal(result.state.loginTerminalTabId);
      if(accepted && !request.action && (request.method==="browser" || request.methodId) && result.login?.url && !tabId.startsWith("mesh:"))await nativeBridge.openUrl(result.login.url);
      return accepted;
    }catch(failure){
      if(owns()){
        const secret=request.apiKey ?? request.code;
        const message=runtimeLoginErrorMessage(failure,request.action);
        const safe=secret?message.replaceAll(secret,"<redacted>"):message;
        if(isCode && loginId){
          if(isProvenPreWriteRefusal(failure)){
            submitted.current.delete(attempt);setCodeState({loginId,status:"refused",reason:safe});setError(safe);
          }else setCodeState({loginId,status:"uncertain",reason:UNCERTAIN_CODE_REASON});
        }else setError(safe);
      }
      return false;
    }finally{
      if(gates.current.get(key)===token)gates.current.delete(key);
      if(current.current)setWorking(previous=>previous?.token===token?null:previous);
    }
  }
  return {busy:working?.attempt===attempt,error,codeState,operate,openTerminal};
}
