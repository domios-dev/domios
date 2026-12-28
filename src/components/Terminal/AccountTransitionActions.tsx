import { memo, useState } from "react";
import type { Tab } from "../../lib/types";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { useTabAccounts } from "../../hooks/useAccountSelectors";
import { useMultiplexer } from "../../store/multiplexer/hooks";
import { useMuxStateStore } from "../../store/multiplexer/selectorStore";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { managedTabPresentation } from "../../lib/managedTab";
import { t } from "../../i18n";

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
  if(transition.status==="waiting" || transition.status==="switching")return <RecoveryNotice needsAttention={false} cause="account" severity="grey" busy testId="account-transition" title={transition.cause==="reauth"?t("Updating sign-in…"):t("Switching account…")}/>;
  const all=transition.status==="allExhausted";
  const verification=transition.cause==="verification";
  if (transition.status === "failed" && transition.continuation !== "unsupported") {
    const target = transition.nextIdentity ?? "this account";
    const reason = transition.reason ?? "";
    return <RecoveryNotice needsAttention cause="account" severity="yellow" testId="account-transition"
      title={verification ? t("Couldn't try {target}", { target }) : t("Couldn't switch to {target}", { target })}
      detail={transition.sourceAccountRestored ? t("The conversation is back on {accountIdentity}.", { accountIdentity: transition.accountIdentity }) : reason} details={reason} />;
  }
  const limit=transition.cause==="limit";
  const supported=transition.continuation==="proven" && transition.turnId!=null;
  const next=transition.nextAccountId;
  const nextIdentity=transition.nextIdentity;
  const reset=transition.resetsAtMs==null?null:new Date(transition.resetsAtMs).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
  const title=verification && transition.continuation==="unsupported"?t("{displayName} can't move this conversation to another account", { displayName }):all?t("All {displayName} accounts reached their limits", { displayName }):limit?t("{accountIdentity} reached its limit", { accountIdentity: transition.accountIdentity }):t("Couldn't switch accounts");
  const hint=verification && transition.continuation==="unsupported"?transition.sourceAccountRestored?t("The conversation is back on {accountIdentity}.", { accountIdentity: transition.accountIdentity }):t("The original account could not be restored. Review Details before continuing."):all?(reset?t("The first one resets at {reset}. Send again after that.", { reset }):t("Send again after that.")):limit && !supported
    ?transition.continuation==="unsupported"?t("{displayName} can't move this conversation to another account.", { displayName }):t("Moving this conversation to another account isn't confirmed yet.")
    :reset?t("It resets at {reset}.", { reset }):transition.reason ?? t("Choose an available account.");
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
  return <RecoveryNotice needsAttention={!limit || Boolean(failure)} cause="account" severity="yellow" testId="account-transition" title={title} detail={failure ? t("Couldn't switch accounts. Try again.") : hint}
    details={[failure && String(failure),transition.reason,exhausted].filter(Boolean).join("\n")}
    primary={all || !next ? {label:limit?t("Add account"):t("Open accounts"),run:()=>{window.dispatchEvent(new CustomEvent("codeterm:open-panel",{detail:{panel:`settings:accounts:${tab.agent_type}`}}));}}
      : {label:supported?t("Continue on {nextIdentity}", { nextIdentity: nextIdentity ?? "" }):t("Start a new tab on {nextIdentity}", { nextIdentity: nextIdentity ?? "" }),loading:busy,disabled:locked,run:()=>{void act();}}}/>;
}
