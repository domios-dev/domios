import {useEffect,useRef,useState} from "react";
import {invoke} from "../../lib/bridge";
import {nativeBridge} from "../../lib/nativeBridge";
import {parseCompositeTabId} from "../../lib/remoteTabTransport";
import type {AgentRuntimeState} from "../../lib/agentRuntimeState";
import {runtimeLoginErrorMessage} from "./runtimeLoginError";
import {loginAttemptKey, loginIdentityKey} from "./runtimeLoginIdentity";

export type CodeSubmissionUiState = {
  loginId: string;
  status: "submitted" | "accepted" | "completed" | "uncertain" | "refused";
  reason?: string;
};

export type RuntimeLoginOperationGuard = <T>(apply: () => T | Promise<T>, discard: (unavailable: boolean) => T | Promise<T>) => Promise<T>;

export type RuntimeLoginReply = {
  failure?: {loginId?:string|null;startId?:string|null;reason:string;error?:string;kind?:"closing"|"cleanup"|"expired"|null}|null;
  startId?: string | null;
  endedStartId?: string;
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

function endedBeforeRegistration(failure: unknown, id: string | undefined): boolean {
  if (!id) return false;
  const record = failure && typeof failure === "object" ? failure as {body?:unknown;message?:unknown} : undefined;
  const raw = typeof failure === "string" ? failure : record?.body ?? record?.message;
  if (typeof raw !== "string") return false;
  try {
    const value = JSON.parse(raw.slice(raw.indexOf("{"))) as {outcome?:unknown;endedStartId?:unknown;error?:{code?:unknown}};
    return value.outcome === "refused" && value.endedStartId === id && value.error?.code === "login_start_unknown";
  } catch { return false; }
}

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
  failedAttempt?:RuntimeLoginReply["failure"],
  beginOperation?:()=>RuntimeLoginOperationGuard,
) {
  const identity = loginIdentityKey(state);
  const attempt = loginAttemptKey(state);
  const instance = state?.loginIdentity?.instance;
  const daemon = useRef({instance, generation:0});
  const replaced = Boolean(instance && daemon.current.instance && instance !== daemon.current.instance);
  if (instance && instance !== daemon.current.instance) {
    daemon.current = {instance, generation:daemon.current.generation + (replaced ? 1 : 0)};
  }
  const scope=JSON.stringify([tabId,state?.loginBinding?.providerId ?? providerId,state?.loginBinding?.account ?? "default",state?.loginBinding?.nonce,daemon.current.generation]);
  const startKey=`start:${scope}`, controlKey=`control:${startKey}`;
  const [working,setWorking]=useState<{attempt:string;key:string;token:number}|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [codeState,setCodeState]=useState<CodeSubmissionUiState|null>(null);
  const gates=useRef(new Map<string,{token:number;cancel:boolean;startId?:string}>());
  const serial=useRef(0);
  const current=useRef(false);
  const latest=useRef({identity,attempt,currentIdentity,scope,startId:state?.startId,loginId:state?.login?.loginId});
  latest.current={identity,attempt,currentIdentity,scope,startId:state?.startId,loginId:state?.login?.loginId};
  const submitted=useRef(new Set<string>());
  const localStart=useRef<{id:string;scope:string;previous?:string|null;previousLoginId?:string|null}|null>(null);
  if (replaced) {
    gates.current.clear();
    submitted.current.clear();
    localStart.current = null;
    setWorking(null); setError(null); setCodeState(null);
  }
  if(localStart.current && localStart.current.scope!==scope)localStart.current=null;
  if(localStart.current && state?.startId && state.startId!==localStart.current.id && state.startId!==localStart.current.previous)localStart.current=null;
  if(localStart.current && failedAttempt?.startId===localStart.current.id)localStart.current=null;
  if(state?.startId===localStart.current?.id && state?.login && state.login.status!=="pending")localStart.current=null;
  const hasPendingAttempt=Boolean(localStart.current || state?.login?.status==="pending");
  useEffect(()=>{current.current=true;return ()=>{current.current=false;};},[]);
  useEffect(()=>{
    for(const [key,gate] of gates.current) {
      if((key!==attempt && key!==startKey && key!==controlKey)
        || (gate.startId && state?.startId && gate.startId!==state.startId && localStart.current?.id!==gate.startId))gates.current.delete(key);
    }
  },[attempt,startKey,controlKey,state?.startId]);
  useEffect(()=>{setError(null);},[state?.login?.loginId]);
  async function operate(request:{action?:string;method?:string;methodId?:string;apiKey?:string;account?:string;code?:string;ownerConfirmed?:boolean}, typedFor?:string) {
    const finish: RuntimeLoginOperationGuard = beginOperation?.() ?? (async apply => apply());
    const control=request.action==="cancel" || request.action==="replace";
    const isCode=request.action==="code";
    const isConfirmBilling=request.action==="confirm_billing";
    const canceledFailure=request.action==="cancel"?failedAttempt:null;
    const loginId=state?.login?.loginId ?? canceledFailure?.loginId;
    const starting=!request.action || ["start","replace","recover_send_login","api_key","terminal"].includes(request.action);
    const targetStart=localStart.current?.id ?? state?.startId ?? canceledFailure?.startId ?? undefined;
    if(request.action==="cancel" && !targetStart && !loginId)return true;
    const activeIdentity=()=>latest.current.currentIdentity?.() ?? latest.current.identity;
    if(request.apiKey && identity!==activeIdentity())return false;
    if(isCode && ((typedFor ?? identity)!==activeIdentity() || identity!==activeIdentity()))return false;
    if(isCode && loginId){
      const locked=state?.codeSubmission?.loginId===loginId
        && ["submitted","accepted","completed","uncertain"].includes(state.codeSubmission.status);
      const failedBeforeWrite=state?.codeSubmission?.loginId===loginId && state.codeSubmission.status==="failed" && state.login?.status==="pending";
      if((submitted.current.has(attempt) && !failedBeforeWrite) || locked)return false;
    }
    const key=control ? controlKey : starting ? startKey : attempt;
    const activeGate=gates.current.get(key);
    if(activeGate && (request.action!=="cancel" || activeGate.cancel))return false;
    if(control){gates.current.delete(attempt);gates.current.delete(startKey);}
    const token=++serial.current;
    const startId=starting?crypto.randomUUID():targetStart;
    if(starting)localStart.current={id:startId!,scope,previous:state?.startId,previousLoginId:loginId};
    gates.current.set(key,{token,cancel:request.action==="cancel",startId});
    const owns=()=>current.current && gates.current.get(key)?.token===token
      && (starting ? latest.current.scope===scope && localStart.current?.id===startId
          && (activeIdentity()===identity || !latest.current.loginId || latest.current.startId===startId
            || (latest.current.startId===localStart.current?.previous && latest.current.loginId===localStart.current?.previousLoginId))
        : request.action==="cancel" && targetStart ? latest.current.scope===scope
          && (!latest.current.startId || latest.current.startId===targetStart || latest.current.startId===localStart.current?.previous)
          && (!localStart.current || localStart.current.id===targetStart)
          && (activeIdentity()===identity || !latest.current.loginId || latest.current.startId===targetStart || latest.current.loginId===loginId)
        : activeIdentity()===identity);
    const discard = (unavailable: boolean) => {
      if (current.current && gates.current.get(key)?.token === token) {
        gates.current.delete(key);
        if (localStart.current?.id === startId) localStart.current = null;
        if (unavailable) setError(runtimeLoginErrorMessage(undefined));
      }
      return false;
    };
    setWorking({attempt,key,token});setError(null);
    if(isCode && loginId){submitted.current.add(attempt);setCodeState({loginId,status:"submitted"});}
    try{
      const binding=(isCode || isConfirmBilling) ? buildCodeBinding(tabId,providerId,state) : state?.loginBinding;
      const call=invoke<RuntimeLoginReply>("agent_runtime_login",{tabId,request:{...request,...(providerId?{providerId}:{}),
        ...(startId?{startId}:{}),...(request.action==="replace" && targetStart?{replacesStartId:targetStart}:{}),
        ...(binding?{binding}:{}),...(request.action && loginId?{loginId}:{})}});
      const result=await (control ? replacementDeadline(call) : call);
      return await finish(async () => {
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
        if(accepted && request.action==="cancel" && localStart.current?.id===targetStart)localStart.current=null;
        if(accepted && starting) {
          const canonical=result.startId ?? result.state?.startId;
          const pending=result.login?.status==="pending" || result.state?.login?.status==="pending";
          localStart.current=pending?{id:canonical ?? startId!,scope,previous:state?.startId,previousLoginId:loginId}:null;
        }
        if(accepted)onResult?.(result);
        if(accepted && !request.action && (request.method==="browser" || request.methodId) && result.login?.url && !tabId.startsWith("mesh:"))await nativeBridge.openUrl(result.login.url);
        return accepted;
      }, discard);
    }catch(failure){
      return await finish(() => {
        if(owns()){
          if(request.action==="cancel" && endedBeforeRegistration(failure,targetStart)) {
            if(localStart.current?.id===targetStart)localStart.current=null;
            setError(null);
            return true;
          }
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
      }, discard);
    }finally{
      if(gates.current.get(key)?.token===token)gates.current.delete(key);
      if(current.current)setWorking(previous=>previous?.token===token?null:previous);
    }
  }
  const busy=Boolean(working && gates.current.get(working.key)?.token===working.token
    && (working.attempt===attempt || working.key===startKey || working.key===controlKey));
  return {busy,error,codeState,operate,hasPendingAttempt};
}
