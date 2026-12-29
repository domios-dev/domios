import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useEffect,useRef,useState, type ReactNode } from "react";
import { useRuntimeLogin, type RuntimeLoginReply } from "./useRuntimeLogin";
import { nativeBridge } from "../../lib/nativeBridge";
import { runtimeAccountChange, runtimeAccountMode, runtimeAuthBlockedAfterSignIn, runtimeAuthBlockedSummary, runtimeBillingChanged, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { spawnAiHelper, withAiHelperContext } from "../../lib/aiHelperSpawn";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { useAiHelperLaunch } from "../../lib/useAiHelperLaunch";
import { credentialOwnerFailure, CredentialOwnerRecovery } from "./CredentialOwnerRecovery";
import { openNeighborPage } from "../Neighbors/neighborFocus";
import { RecoveryNotice, type RecoveryAction } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";
import { usePendingLoginProjection } from "./usePendingLoginProjection";
import { loginAttemptKey, loginIdentityKey } from "./runtimeLoginIdentity";
import { runtimeLoginErrorMessage } from "./runtimeLoginError";
import { RuntimeSignInCard } from "./RuntimeSignInCard";
import { redactSecrets } from "./recovery/recoveryQueue";

function runtimeSignedIn(state: AgentRuntimeState): boolean {
  if (state.login?.status === "pending") return false;
  return state.auth === "signedIn" || (state.auth !== "signedOut" && state.authentication?.state === "authenticated");
}

const VALID_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/**
 * Whether a tab must sign in before it can start: the agent said so (needs_auth), a sign-in is under way, the harness
 * reports it is signed out with a way to sign in, or credentials are missing. An agent that has not reported its state
 * ("unknown") is not asked to sign in: it may already work with a configured key.
 */
export function runtimeSignInRequired(state: AgentRuntimeState | null | undefined): boolean {
  if (!state || runtimeSignedIn(state)) return false;
  if (state.state === "loginPending" || state.login?.status === "pending") return true;
  if (state.authentication?.state === "needs_auth") return true;
  if (state.requiredSecrets?.length) return true;
  return state.auth === "signedOut" && Boolean(state.loginMethods?.length || state.loginChoices?.length);
}

const method = "inline-flex items-center justify-center gap-1.5 rounded-full border border-[var(--ct-border)] bg-[var(--ct-bg)] px-3.5 py-1.5 text-[13px] text-[var(--ct-fg)] transition-colors hover:bg-[var(--ct-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--ct-border-focus)] disabled:opacity-50";
const primary = `${method} border-[color-mix(in_srgb,var(--ct-accent)_45%,var(--ct-border))] text-[var(--ct-accent)]`;
const quiet = "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-[var(--ct-muted-fg)] transition-colors hover:text-[var(--ct-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-border-focus)] disabled:opacity-50";

interface RuntimeLoginActionsProps {
  isActive?: boolean;
  providerId?: string; tabId: string; state: AgentRuntimeState; iconSvg?: string | null; onCheck?: () => void; variant?: "center" | "inline" | "dock";
  isGeneralAgent?: boolean;
  neighborFriendshipId?: string | null;
  providerDisplayName?: string | null;
  title?: string;
  hint?: string;
  actions?: ReactNode;
  onCancel?:()=>void;
  onLoginReply?: (reply: RuntimeLoginReply) => void;
  credentialRecovery?: boolean;
}

export function RuntimeLoginActions(props: RuntimeLoginActionsProps) {
  if (props.state.login?.status !== "pending" && runtimeAuthBlockedAfterSignIn(props.state)) {
    return <RuntimeAuthenticatedAuthorityCard {...props} />;
  }
  if (runtimeSignedIn(props.state)) return null;
  const remote = props.tabId.startsWith("mesh:");
  // Detached remote cards merge live loginBinding/epoch replies in place; keep those out of the key so codeState survives.
  const contextKey = remote
    ? JSON.stringify([props.tabId, props.providerId])
    : JSON.stringify([props.tabId, props.providerId, props.state.loginBinding?.nonce, props.state.epoch]);
  return <RuntimeLoginContext key={contextKey} {...props} />;
}

/** Re-checks when the person returns from a terminal or browser where they may have signed in. */
export function useReturnToWindow(enabled: boolean, check: () => void) {
  const latest = useLatestCallback(check, []);
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener("focus", latest);
    return () => window.removeEventListener("focus", latest);
  }, [enabled, latest]);
}

function RuntimeAuthenticatedAuthorityCard({ tabId, providerId, state, isActive = true, isGeneralAgent, neighborFriendshipId, providerDisplayName, variant = "inline", onCheck, onLoginReply }: RuntimeLoginActionsProps) {
  const authority = state.authAuthority;
  const change = runtimeAccountChange(state);
  const isConcierge = Boolean(neighborFriendshipId);
  const summary = runtimeAuthBlockedSummary(state, { isConcierge, providerName: providerDisplayName });
  const provider = providerDisplayName?.trim() || state.loginProviderName?.trim() || state.agentName?.trim() || "Provider";
  const remote = tabId.startsWith("mesh:");
  const { busy, error, operate } = useRuntimeLogin(tabId, providerId, state, onLoginReply);
  const canRecheck = Boolean(providerId || state.loginChoices?.length || onCheck);
  const mode = runtimeAccountMode(authority);
  const changedTo = authority ? runtimeBillingChanged(authority) : null;
  const profile = authority?.targetAccount && authority.targetAccount !== "default" ? authority.targetAccount : null;
  const choices = change || !authority ? []
    : authority.billingConfirmationRequired
      ? [(authority.signInBillingMode ?? "subscription") === "subscription"
        ? { id: "subscription", label: t("Use subscription") } : { id: "account", label: t("Use my sign-in") },
      { id: "console", label: t("Use API key") }]
      : changedTo
        ? [{ id: changedTo === "api" ? "console" : changedTo, label: t("Use {mode}", { mode: mode ?? "" }) }]
        : [];
  const decision = Boolean(change) || choices.length > 0;
  const conciergeSubscription = isConcierge && !decision && authority?.billingMode === "subscription";
  const canOpenAccountSettings = !remote && Boolean(providerId && VALID_PROVIDER_ID.test(providerId));
  const openPanel = (panel: string) => {
    window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel } }));
  };
  const openAccountSettings = () => openPanel(`settings:accounts:${providerId}`);
  const openConciergeAgent = () => {
    if (neighborFriendshipId) openNeighborPage(neighborFriendshipId, "concierge");
  };
  const recheck = () => {
    if (providerId || state.loginChoices?.length) void operate({ action: "check" });
    else onCheck?.();
  };
  useReturnToWindow(isActive && !remote && !busy && canRecheck, recheck);
  if (!summary) return null;
  if (variant === "dock") {
    const accountFacts = !change ? [
      authority?.accountLabel ? `Account: ${authority.accountLabel}` : null,
      authority?.organization ? `Organization: ${authority.organization}` : null,
      profile ? `Profile: ${profile}` : null,
      mode && !authority?.billingConfirmationRequired ? `Paid with: ${mode}` : null,
    ].filter(Boolean).join(" · ") : "";
    const fallbackSecondary: RecoveryAction | undefined = canOpenAccountSettings
      ? { label: t("Account settings"), disabled: busy, run: openAccountSettings }
      : canRecheck ? { label: busy ? t("Checking…") : t("Check again"), disabled: busy, run: recheck } : undefined;
    let dockPrimary: RecoveryAction | undefined;
    let dockSecondary: RecoveryAction | undefined;
    if (change) {
      dockPrimary = !remote
        ? { label: t("Continue with {to}", { to: change.to }), loading: busy, run: () => { void operate({ action: "accept_account", account: change.id, ownerConfirmed: true }); } }
        : undefined;
      dockSecondary = fallbackSecondary;
    } else if (choices.length >= 2) {
      dockPrimary = { label: choices[0].label, loading: busy, run: () => { void operate({ action: "confirm_billing", account: choices[0].id, ownerConfirmed: true }); } };
      dockSecondary = { label: choices[1].label, disabled: busy, run: () => { void operate({ action: "confirm_billing", account: choices[1].id, ownerConfirmed: true }); } };
    } else if (choices.length === 1) {
      dockPrimary = { label: choices[0].label, loading: busy, run: () => { void operate({ action: "confirm_billing", account: choices[0].id, ownerConfirmed: true }); } };
      dockSecondary = fallbackSecondary;
    } else if (conciergeSubscription) {
      dockPrimary = !remote ? { label: t("Change agent"), disabled: busy, run: openConciergeAgent } : undefined;
      dockSecondary = fallbackSecondary;
    } else if (canOpenAccountSettings) {
      dockPrimary = { label: t("Account settings"), disabled: busy, run: openAccountSettings };
      dockSecondary = !remote && isGeneralAgent
        ? { label: t("Agent settings"), disabled: busy, run: () => openPanel("settings:agents") }
        : canRecheck ? { label: busy ? t("Checking…") : t("Check again"), disabled: busy, run: recheck } : undefined;
    } else if (!remote && isGeneralAgent) {
      dockPrimary = { label: t("Agent settings"), disabled: busy, run: () => openPanel("settings:agents") };
      dockSecondary = canRecheck ? { label: busy ? t("Checking…") : t("Check again"), disabled: busy, run: recheck } : undefined;
    } else if (canRecheck) {
      dockPrimary = { label: busy ? t("Checking…") : t("Check again"), loading: busy, run: recheck };
    }
    return (
      <RecoveryNotice needsAttention
        cause="auth"
        severity="yellow"
        testId="chat-auth-blocked"
        title={summary.title}
        detail={summary.detail}
        details={accountFacts || undefined}
        primary={dockPrimary}
        secondary={dockSecondary}
        body={error ? (
          <div className="w-full text-left">
            <InlineErrorNotice error={error} operation={decision ? "choosing the account" : "checking the account"} blocking />
          </div>
        ) : undefined}
        bodyOpen={Boolean(error)}
      />
    );
  }
  return (
    <section
      role="status"
      aria-label={t("{provider} account", { provider })}
      className="mx-auto mb-2 flex w-full max-w-4xl flex-col gap-1.5 rounded-xl border border-[var(--ct-border)] bg-[color-mix(in_srgb,var(--ct-surface)_70%,transparent)] px-4 py-3 text-[12px] text-[var(--ct-muted-fg)]"
    >
      <div className="font-semibold text-[var(--ct-fg)]">{summary.title}</div>
      <p className="m-0 text-[var(--ct-fg)]">{summary.detail}</p>
      {!change && (authority?.accountLabel || profile || mode) && (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {authority?.accountLabel && <span>{t("Account: {account}", { account: authority.accountLabel })}</span>}
          {authority?.organization && <span>{t("Organization: {organization}", { organization: authority.organization })}</span>}
          {profile && <span>{t("Profile: {profile}", { profile })}</span>}
          {mode && !authority?.billingConfirmationRequired && <span>{t("Paid with: {mode}", { mode })}</span>}
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {change && !remote && <button type="button" className={primary} disabled={busy}
          onClick={() => { void operate({ action: "accept_account", account: change.id, ownerConfirmed: true }); }}>
          {t("Continue with {account}", { account: change.to })}
        </button>}
        {choices.map(choice => <button key={choice.id} type="button" className={primary} disabled={busy}
          onClick={() => { void operate({ action: "confirm_billing", account: choice.id, ownerConfirmed: true }); }}>
          {choice.label}
        </button>)}
        {conciergeSubscription && !remote && <button type="button" className={primary} disabled={busy}
          onClick={openConciergeAgent}>Change agent</button>}
        {canOpenAccountSettings && <button type="button" className={decision || conciergeSubscription ? method : primary} disabled={busy}
          onClick={openAccountSettings}>Account settings</button>}
        {!remote && isGeneralAgent && !decision && !conciergeSubscription && <button type="button" className={method} disabled={busy}
          onClick={() => openPanel("settings:agents")}>Agent settings</button>}
        {canRecheck && <button type="button" className={method} disabled={busy} onClick={recheck}>{busy ? t("Checking…") : t("Check again")}</button>}
      </div>
      {error && <div className="w-full text-left">
        <InlineErrorNotice error={error} operation={decision ? "choosing the account" : "checking the account"} blocking />
      </div>}
    </section>
  );
}

function RuntimeLoginContext({ tabId, state: incoming, isActive = true, onCheck, providerId, variant = "inline", title: customTitle, hint: customHint,actions:customActions,onCancel,onLoginReply,credentialRecovery }: RuntimeLoginActionsProps) {
  const {state, checked, failure: loginFailure, receive, beginOperation, currentIdentity} = usePendingLoginProjection(tabId, incoming, isActive, onLoginReply);
  const identity = loginIdentityKey(state);
  const attempt = loginAttemptKey(state);
  const [keyEntry, setKeyEntry] = useState(false);
  const [keyMethod, setKeyMethod] = useState<string | undefined>();
  const [codeEntry, setCodeEntry] = useState({attempt, value:""});
  const code = codeEntry.attempt === attempt ? codeEntry.value : "";
  const setCode = (value:string) => setCodeEntry({attempt,value});
  const [apiKey, setApiKey] = useState("");
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [linkCopyFailed, setLinkCopyFailed] = useState(false);
  const [codeCopyFailed, setCodeCopyFailed] = useState(false);
  useEffect(()=>{setCodeEntry({attempt,value:""});setApiKey("");setReplacement(null);setCopied(false);setLinkCopied(false);setLinkCopyFailed(false);setCodeCopyFailed(false);},[attempt]);
  const [sentLogin, setSentLogin] = useState<string | undefined>();
  const [replacement, setReplacement] = useState<string | null>(null);
  const recoveryIntent = useRef(0);
  const { busy, error, codeState, operate, hasPendingAttempt } = useRuntimeLogin(tabId, providerId, state, receive, currentIdentity, loginFailure, beginOperation);
  const helper = useAiHelperLaunch("sign-in-help-failure");
  const remote = tabId.startsWith("mesh:");
  const expired = state.login?.status === "pending" && state.login.expiresAtMs != null && state.login.expiresAtMs <= Date.now();
  const login = expired ? { ...state.login, status: "failed" as const, url: undefined, userCode: undefined, error: "This sign-in expired. Start again." } : state.login;
  const pending = login?.status === "pending";
  const restoring = !login && state.state === "loginPending" && !checked;
  const attemptCouldExist = pending || restoring || busy || login?.status === "completed";
  const serverCodeState = pending && login?.loginId && state.codeSubmission?.loginId === login.loginId ? state.codeSubmission : null;
  const localCodeState = pending && login?.loginId && codeState?.loginId === login.loginId ? codeState : null;
  const activeCodeStatus = serverCodeState?.status ?? (localCodeState?.status === "refused" ? "failed" : localCodeState?.status) ?? null;
  const codeLocked = activeCodeStatus === "submitted" || activeCodeStatus === "accepted" || activeCodeStatus === "completed" || activeCodeStatus === "uncertain";
  const uncertainReason = activeCodeStatus === "uncertain" ? (serverCodeState?.reason ?? localCodeState?.reason ?? "Code delivery is uncertain and was not replayed. Wait or cancel to start a new sign-in.") : null;
  const provider = state.loginProviderName ?? state.agentName ?? "the agent";
  const displayProvider = state.loginProviderName ?? state.agentName ?? t("the agent");
  const methods = state.loginMethods ?? [];
  const declared=Boolean(state.authentication?.methods.some(entry=>entry.input !== undefined));
  const preferredStarted=useRef(false);
  useEffect(()=>{
    const preferred=state.preferredLoginMethod;
    if(!isActive || credentialRecovery || !preferred || preferredStarted.current || login || state.state==="loading" || (!checked && !preferred.apiKey) || busy || remote)return;
    const declaredMethod=preferred.methodId?state.authentication?.methods.find(entry=>entry.id===preferred.methodId && entry.available):undefined;
    const choice=preferred.choice?state.loginChoices?.find(entry=>entry.id===preferred.choice):undefined;
    if(preferred.methodId && !declaredMethod)return;
    if(preferred.choice && !choice)return;
    if(!preferred.methodId && preferred.method && !methods.includes(preferred.method as "browser"|"device"|"apiKey"))return;
    preferredStarted.current=true;
    if(preferred.apiKey || preferred.method==="apiKey" || declaredMethod?.input==="apiKey") {setKeyMethod(preferred.methodId);setKeyEntry(true);}
    else void operate(preferred.methodId?{methodId:preferred.methodId}:{method:preferred.method,account:preferred.choice});
  },[state.preferredLoginMethod,state.state,state.authentication?.methods,state.loginChoices,login,busy,remote,methods,operate,credentialRecovery,checked,isActive]);
  const rawFailure = error ?? loginFailure?.error ?? loginFailure?.reason ?? login?.error ?? (state.state==="degraded" ? state.reason ?? undefined : undefined);
  const failure = rawFailure ? runtimeLoginErrorMessage(rawFailure) : undefined;
  const title = customTitle ?? t("Sign in to {provider}", { provider: displayProvider });
  const askGeneral = () => helper.launch(() => spawnAiHelper({
    // i18n-ignore: helper task metadata is sent to the daemon and agent in English.
    title: "SignIn", description: "Sign in to " + provider,
    task: withAiHelperContext("Help me sign in to " + provider + " for a Domios agent tab that is waiting for it. Check what it needs, guide me through it here, then confirm the tab can start. Reply in my language."),
  }));
  const firstDeclared = state.authentication?.methods.find(entry => entry.available && entry.input !== "apiKey" && !state.apiKeyMethods?.includes(entry.id));
  const firstChoice = state.loginChoices?.[0];
  const keyStart = state.authentication?.methods.find(entry => entry.available && (entry.input === "apiKey" || state.apiKeyMethods?.includes(entry.id)));
  const start = credentialRecovery ? { action: "recover_send_login", method: "browser" as const }
    : firstDeclared ? { methodId: firstDeclared.id }
    : firstChoice ? { method: "browser" as const, account: firstChoice.id }
    : !declared && methods.includes("browser") ? { method: "browser" as const }
    : !declared && methods.includes("device") ? { method: "device" as const } : null;
  const restart = () => {
    const intent = ++recoveryIntent.current;
    setReplacement(null);
    setCode("");
    setApiKey("");
    if (login?.method === "apiKey" || !start && !login && (keyStart || methods.includes("apiKey"))) {
      if (!hasPendingAttempt) { setKeyMethod(keyStart?.id); setKeyEntry(true); return; }
      void operate({ action: "cancel" }).then(cancelled => {
        if (cancelled && recoveryIntent.current === intent) { setKeyMethod(keyStart?.id); setKeyEntry(true); }
      });
      return;
    }
    if (!start && !login) {
      void operate({ action: "replace", ownerConfirmed: true });
      return;
    }
    void operate({ ...start, action: "replace", ownerConfirmed: true, method: login?.method ?? start?.method ?? "browser",
      ...(login?.choice ? { methodId: login.choice } : {}) });
  };
  const cancel = () => {
    recoveryIntent.current++;
    setReplacement(null); setCode(""); setApiKey(""); setKeyEntry(false); setKeyMethod(undefined);
    if (onCancel && !loginFailure) onCancel();
    else void operate({ action: "cancel" }).then(canceled => { if (canceled) onCancel?.(); });
  };
  const failed = expired || login?.status === "failed" || (!pending && Boolean(error || loginFailure));
  const checking = activeCodeStatus === "submitted" || activeCodeStatus === "accepted" || activeCodeStatus === "completed";
  const codeAvailable = Boolean(checked && pending && (login.codeInput || state.loginCodeInput));
  const codeSupported = Boolean(login?.codeInput || state.loginCodeInput);
  const activeFooter = attemptCouldExist || hasPendingAttempt || keyEntry || failed && Boolean(login?.loginId || loginFailure?.startId);
  const description = expired || loginFailure?.kind === "expired" ? t("This sign-in expired. Start again.")
    : failed && loginFailure?.kind === "closing" ? t("The previous sign-in is still closing. Try again.")
    : failed && loginFailure?.kind === "cleanup" ? t("The previous agent still has a process running. Restart this tab, then sign in again.")
    : failed ? t("We couldn't sign you in. Start again.")
    : uncertainReason ? t("Still waiting for confirmation. Wait or start again.")
    : checking ? t("Checking your code. This may take a moment.")
    : codeCopyFailed ? t("Touch and hold the sign-in code to copy it.")
    : linkCopyFailed ? t("Touch and hold the sign-in link to copy it.")
    : pending && failure ? t("That action didn't finish. Try again or start again.")
    : customHint ?? (pending || restoring
      ? login?.method === "terminal" ? t("Finish signing in in the terminal.")
        : login?.url ? t("Finish signing in on the page you opened.") : t("Continue signing in with {provider}.", { provider })
      : t("Sign in to continue the conversation."));
  const copyLink = () => {
    if (!login?.url) return;
    const copyingFor = identity;
    void (async () => {
      try {
        await navigator.clipboard.writeText(login.url!);
        if (copyingFor !== currentIdentity()) return;
        setLinkCopied(true); setLinkCopyFailed(false);
      } catch {
        if (copyingFor === currentIdentity()) setLinkCopyFailed(true);
      }
    })();
  };
  const hasDetails = Boolean(failure && !/https?:\/\//i.test(failure) || login?.instructions || state.requiredSecrets?.length
    || !credentialRecovery && login?.loginId && credentialOwnerFailure(login.error));
  const hasAlternatives = hasDetails || Boolean(!failed && (customActions || !pending && !credentialRecovery
    || pending && (login.url || state.loginChoices?.some(choice => choice.id !== login.choice))) || !activeFooter && onCancel);
  const alternatives = <>
    {!failed && customActions}
    {!failed && !pending && !credentialRecovery && <>
      {state.authentication?.methods.map(entry => {
        const needsKey = entry.input === "apiKey" || Boolean(state.apiKeyMethods?.includes(entry.id));
        const takesKey = !remote && needsKey;
        const reason = remote && needsKey ? t("Enter this key on the owning machine.") : entry.unavailableReason;
        return <button key={entry.id} className={method} type="button" disabled={busy || !entry.available || (remote && needsKey)}
          title={reason} aria-description={reason}
          onClick={() => { if (takesKey) { setKeyMethod(entry.id); setKeyEntry(true); } else void operate({ methodId: entry.id }); }}>{entry.name}</button>;
      })}
      {state.loginChoices?.map(choice => <button key={choice.id} className={method} type="button" disabled={busy}
        onClick={() => { void operate({ method: "browser", account: choice.id }); }}>{choice.label}</button>)}
      {!declared && !state.loginChoices?.length && methods.includes("browser") && <button className={method} type="button" disabled={busy}
        onClick={() => { void operate({ method: "browser" }); }}>Continue in browser</button>}
      {!declared && methods.includes("device") && <button className={method} type="button" disabled={busy}
        onClick={() => { void operate({ method: "device" }); }}>Use a code</button>}
      {!declared && !remote && methods.includes("apiKey") && <button className={method} type="button" disabled={busy}
        onClick={() => setKeyEntry(true)}>Use an API key</button>}
      {!remote && state.loginTerminal && <button className={method} type="button" disabled={busy}
        onClick={() => { void operate({ action: "terminal" }); }}>Use a terminal</button>}
    </>}
    {pending && state.loginChoices?.filter(choice => choice.id !== login.choice).map(choice => <button key={choice.id} type="button" className={method}
      disabled={busy} onClick={() => setReplacement(choice.id)}>{choice.label}</button>)}
    {pending && login.url && <button className={quiet} type="button" disabled={busy || sentLogin === login.loginId}
      onClick={() => { void operate({ action: "notify" }).then(sent => { if (sent) setSentLogin(login.loginId); }); }}>
      {sentLogin === login.loginId ? t("Notification requested") : t("Send to my phone")}</button>}
    {!failed && !pending && !credentialRecovery && <>
      {onCheck && <button className={quiet} type="button" disabled={busy}
        onClick={state.loginChoices?.length ? () => { void operate({ action: "check" }); } : onCheck}>{t("Already signed in?")}</button>}
      <button className={quiet} type="button" disabled={helper.launching} onClick={askGeneral}>{helper.launching ? t("Opening…") : t("Ask the General agent")}</button>
    </>}
    {!activeFooter && onCancel && <button className={quiet} type="button" onClick={cancel}>{t("Cancel")}</button>}
    {!credentialRecovery && <CredentialOwnerRecovery key={login?.loginId} tabId={tabId} providerId={providerId} loginId={login?.loginId}
      error={login?.error} busy={busy} onRecover={async () => {
        if (!await operate({ action: "backupCredentials", ownerConfirmed: true })) throw new Error("The saved sign-in could not be backed up. Check the sign-in error and try again.");
      }} />}
    {failure && !/https?:\/\//i.test(failure) && <details><summary>{t("Details")}</summary><p>{redactSecrets(failure)}</p></details>}
    {login?.instructions && <details><summary>{t("Sign-in instructions")}</summary><p>{t(login.instructions)}</p></details>}
    {state.requiredSecrets?.length ? <div role="status" aria-label={t("Required credentials")}>
      {t("Add {join} in Settings › Secrets, then check again.", { join: state.requiredSecrets.join(", ") })}
    </div> : null}
  </>;
  const codeRow = keyEntry && !pending ? <form aria-label={t("API key sign-in")} className="ct-runtime-sign-in__code-row"
    onSubmit={event => {
      event.preventDefault();
      const key = apiKey; const methodId = keyMethod;
      setApiKey(""); setKeyEntry(false); setKeyMethod(undefined);
      void operate(methodId ? { methodId, apiKey: key } : { method: "apiKey", apiKey: key });
    }}>
    <input type="password" aria-label={t("API key")} autoComplete="off" spellCheck={false} placeholder={t("Paste your API key")}
      value={apiKey} onChange={event => setApiKey(event.target.value)} />
    <button className="ct-runtime-sign-in__primary" type="submit" disabled={busy || !apiKey.trim()}>{t("Sign in")}</button>
  </form> : pending && (login.userCode || login.method === "device") ? <div className="ct-runtime-sign-in__code-row">
    <output aria-label={t("Device code")} className="select-all font-mono">{login.userCode}</output>
    <button type="button" aria-label={t("Copy device code")} disabled={!checked || !login.userCode} onClick={() => {
      if (!checked || !login.userCode) return;
      const copyingFor = identity;
      void navigator.clipboard.writeText(login.userCode!).then(() => {
        if (copyingFor === currentIdentity()) { setCopied(true); setCodeCopyFailed(false); }
      }).catch(() => {
        if (copyingFor === currentIdentity()) setCodeCopyFailed(true);
      });
    }}>
      {copied ? t("Copied") : t("Copy code", undefined, "runtime-sign-in")}</button>
  </div> : <form aria-label={t("Sign-in code", undefined, "runtime-sign-in")} className="ct-runtime-sign-in__code-row" onSubmit={event => {
    event.preventDefault();
    if (!codeAvailable || !code.trim() || busy || codeLocked) return;
    if (codeEntry.attempt !== attempt || identity !== currentIdentity()) { setCode(""); return; }
    const value = code;
    const fieldEl = event.currentTarget.querySelector<HTMLInputElement>("input");
    if (fieldEl) fieldEl.value = "";
    setCode("");
    void operate({ action: "code", code: value }, identity);
  }}>
    <input type="password" aria-label={t("Sign-in code", undefined, "runtime-sign-in")} value={code} autoComplete="off" spellCheck={false}
      disabled={!codeAvailable || busy || codeLocked} onChange={event => setCode(event.target.value)}
      placeholder={codeAvailable ? t("Paste code", undefined, "runtime-sign-in") : t("Code not available")} />
    <button type="submit" className="ct-runtime-sign-in__primary" aria-label={t("Submit code")}
      disabled={!codeAvailable || busy || codeLocked || !code.trim()}>{checking ? t("Checking…", undefined, "runtime-sign-in") : t("Check code")}</button>
  </form>;
  const mainAction = keyEntry ? null : failed ? <button className="ct-runtime-sign-in__primary" type="button" onClick={restart}>{t("Start again")}</button>
    : pending || restoring ? login?.url ? <a href={login.url} target="_blank" rel="noopener noreferrer" aria-label={t("Open sign-in page")}
      className="ct-runtime-sign-in__primary" onClick={event => { event.preventDefault(); void nativeBridge.openUrl(login.url!); }}>{t("Open sign-in page")}</a>
      : <button className="ct-runtime-sign-in__primary" type="button" disabled>{t("Waiting for sign-in")}</button>
    : customActions ? undefined : <button className="ct-runtime-sign-in__primary" type="button"
      disabled={busy || !(start || !remote && (state.loginTerminal || methods.includes("apiKey") || keyStart))}
      onClick={() => {
        if (start) void operate(start);
        else if (!remote && (methods.includes("apiKey") || keyStart)) {
          setKeyMethod(keyStart?.id);
          setKeyEntry(true);
        } else if (!remote && state.loginTerminal) void operate({ action: "terminal" });
      }}>{t("Sign in")}</button>;

  if (runtimeSignedIn(state)) return null;
  const card = <RuntimeSignInCard title={title} description={description} open={Boolean(keyEntry || (pending || restoring) && !failed && (codeSupported || login?.userCode || login?.method === "device"))}
    testId="chat-sign-in" mainAction={mainAction}
    copyAction={(pending || restoring) && !failed ? login?.url
      ? <button type="button" onClick={copyLink}>{linkCopied ? t("Copied") : t("Copy link")}</button> : undefined : undefined}
    codeLabel={keyEntry ? t("API key") : login?.userCode ? t("Enter this code on the sign-in page")
      : codeSupported ? t("Code from the sign-in page") : t("Sign-in code", undefined, "runtime-sign-in")}
    codeRow={codeRow} hint={!failed && (pending || restoring) ? t("You can leave this screen, the sign-in stays open.") : undefined}
    footer={activeFooter ? <>
      {!failed && (attemptCouldExist || hasPendingAttempt) ? <button type="button" onClick={restart}>{t("Start again")}</button> : <span aria-hidden="true" />}
      <button type="button" onClick={() => {
        if (keyEntry && !attemptCouldExist) { setApiKey(""); setKeyEntry(false); setKeyMethod(undefined); }
        else cancel();
      }}>{t("Cancel")}</button>
    </> : undefined}
    alternatives={hasAlternatives ? alternatives : undefined} alternativesLabel={failed ? t("Details") : undefined}
    question={pending && replacement ? {
      description: t("Replace the open sign-in?"),
      primary: <button type="button" className="ct-runtime-sign-in__primary" disabled={busy} onClick={() => {
        const methodId = replacement; setReplacement(null);
        void operate({ action: "replace", methodId, ownerConfirmed: true });
      }}>{t("Replace sign-in")}</button>,
      secondary: <button type="button" onClick={() => setReplacement(null)}>{t("Keep current sign-in")}</button>,
    } : undefined} />;
  return variant === "dock"
    ? <RecoveryNotice needsAttention cause="auth" severity="yellow" title={title} presentation="card" body={card} />
    : card;
}
