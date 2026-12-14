import { memo, useState } from "react";
import type { Tab } from "../../lib/types";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { useTabAccounts } from "../../hooks/useAccountSelectors";
import { useMultiplexer } from "../../store/multiplexer/hooks";
import { useMuxStateStore } from "../../store/multiplexer/selectorStore";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { managedTabPresentation } from "../../lib/managedTab";

export const AccountTransitionActions = memo(function AccountTransitionActions({tab}:{tab:Tab}) {
  const descriptor=useAgentDescriptor(tab.agent_type);
  return descriptor?.accounts && !tab.remote_peer_id
    ? <AccountTransition key={`${tab.id}:${tab.session_binding_nonce}`} tab={tab} displayName={descriptor.display_name}/>:null;
});

function AccountTransition({tab,displayName}:{tab:Tab;displayName:string}) {
  const accounts=useTabAccounts(tab);
  const {spawnAgentTab,selectTabByTab}=useMultiplexer();
  const muxStore=useMuxStateStore();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const transition=accounts.transition;
  if(!transition || transition.status==="continued")return null;
  if(transition.status==="waiting" || transition.status==="switching")return <RecoveryNotice cause="account" severity="grey" busy testId="account-transition" title={transition.cause==="reauth"?"Updating sign-in…":"Switching account…"}/>;
  const all=transition.status==="allExhausted";
  const verification=transition.cause==="verification";
  if (transition.status === "failed" && transition.continuation !== "unsupported") {
    const target = transition.nextIdentity ?? "this account";
    const reason = transition.reason ?? "";
    return <RecoveryNotice cause="account" severity="yellow" testId="account-transition"
      title={verification ? `Couldn't try ${target}` : `Couldn't switch to ${target}`}
      detail={transition.sourceAccountRestored ? `The conversation is back on ${transition.accountIdentity}.` : reason} details={reason} />;
  }
  const limit=transition.cause==="limit";
  const supported=transition.continuation==="proven" && transition.turnId!=null;
  const next=transition.nextAccountId;
  const nextIdentity=transition.nextIdentity;
  const reset=transition.resetsAtMs==null?null:new Date(transition.resetsAtMs).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
  const title=verification && transition.continuation==="unsupported"?`${displayName} can't move this conversation to another account`:all?`All ${displayName} accounts reached their limits`:limit?`${transition.accountIdentity} reached its limit`:"Couldn't switch accounts";
  const hint=verification && transition.continuation==="unsupported"?transition.sourceAccountRestored?`The conversation is back on ${transition.accountIdentity}.`:"The original account could not be restored. Review Details before continuing.":all?`${reset?`The first one resets at ${reset}. `:""}Send again after that.`:limit && !supported
    ?transition.continuation==="unsupported"?`${displayName} can't move this conversation to another account.`:"Moving this conversation to another account isn't confirmed yet."
    :reset?`It resets at ${reset}.`:transition.reason ?? "Choose an available account.";
  const locked=managedTabPresentation(tab.managed).locked;
  const act=async()=>{
    if(busy || locked || !next)return;
    setBusy(true);setError(null);
    try {
      if(supported && transition.turnId)await accounts.continueOn(next,transition.turnId);
      else {
        const workspace=muxStore.getState().workspaces.find(workspace=>workspace.tabs.includes(tab.id));
        if(!workspace || !tab.agent_type)throw new Error("The tab workspace is unavailable");
        const created=await spawnAgentTab(workspace.id,tab.agent_type,tab.cwd ?? undefined,undefined,undefined,undefined,undefined,undefined,undefined,next);
        if(created)await selectTabByTab(created.workspaceId,created.tabId);
      }
    } catch(failure){setError(String(failure));}finally{setBusy(false);}
  };
  const failure=error ?? accounts.error;
  const exhausted=all?accounts.snapshot?.accounts.map(account=>`${account.name ?? account.identity ?? displayName}${account.resetsAtMs?` — ${new Date(account.resetsAtMs).toLocaleTimeString()}`:""}`).join("\n"):"";
  return <RecoveryNotice cause="account" severity="yellow" testId="account-transition" title={title} detail={failure?"Couldn't switch accounts. Try again.":hint}
    details={[failure && String(failure),transition.reason,exhausted].filter(Boolean).join("\n")}
    primary={all || !next ? {label:limit?"Add account":"Open accounts",run:()=>{window.dispatchEvent(new CustomEvent("codeterm:open-panel",{detail:{panel:`settings:accounts:${tab.agent_type}`}}));}}
      : {label:supported?`Continue on ${nextIdentity}`:`Start a new tab on ${nextIdentity}`,loading:busy,disabled:locked,run:()=>{void act();}}}/>;
}
