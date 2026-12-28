import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useEffect,useRef,useState, type ReactNode } from "react";
import { Check, Copy, KeyRound, Monitor, SquareTerminal } from "lucide-react";
import { useRuntimeLogin, type RuntimeLoginReply } from "./useRuntimeLogin";
import { nativeBridge } from "../../lib/nativeBridge";
import { runtimeAccountChange, runtimeAccountMode, runtimeAuthBlockedAfterSignIn, runtimeAuthBlockedSummary, runtimeBillingChanged, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { spawnAiHelper, withAiHelperContext } from "../../lib/aiHelperSpawn";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { useAiHelperLaunch } from "../../lib/useAiHelperLaunch";
import { ProviderGlyph } from "../ProviderGlyph";
import { BusyState } from "../shared/BusyState";
import { CredentialOwnerRecovery } from "./CredentialOwnerRecovery";
import { openNeighborPage } from "../Neighbors/neighborFocus";
import { RecoveryNotice, type RecoveryAction } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";
import { usePendingLoginProjection } from "./usePendingLoginProjection";
import { loginIdentityKey } from "./runtimeLoginIdentity";
import { runtimeLoginErrorMessage } from "./runtimeLoginError";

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
const field = "min-w-0 flex-1 rounded-full border border-[var(--ct-border)] bg-[var(--ct-bg)] px-3.5 py-1.5 text-[13px] text-[var(--ct-fg)] placeholder:text-[var(--ct-muted-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-border-focus)]";

/**
 * The one sign-in card for any agent tab. `center` sits in the middle of an empty chat; `inline` is a calm notice
 * above the composer once the tab has a conversation. The harness supplies its methods through its runtime state.
 */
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

function RuntimeLoginContext({ tabId, state: incoming, isActive = true, iconSvg, onCheck, providerId, variant = "inline", title: customTitle, hint: customHint,actions:customActions,onCancel,onLoginReply,credentialRecovery }: RuntimeLoginActionsProps) {
  const {state, checked, receive, currentIdentity} = usePendingLoginProjection(tabId, incoming, isActive, onLoginReply);
  const identity = loginIdentityKey(state);
  const [keyEntry, setKeyEntry] = useState(false);
  const [keyMethod, setKeyMethod] = useState<string | undefined>();
  const [codeEntry, setCodeEntry] = useState({identity, value:""});
  const code = codeEntry.identity === identity ? codeEntry.value : "";
  const setCode = (value:string) => setCodeEntry({identity,value});
  const [apiKey, setApiKey] = useState("");
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [linkCopyFailed, setLinkCopyFailed] = useState(false);
  useEffect(()=>{setCodeEntry({identity,value:""});setApiKey("");setReplacement(null);setCopied(false);setLinkCopied(false);setLinkCopyFailed(false);},[identity]);
  const [sentLogin, setSentLogin] = useState<string | undefined>();
  const [replacement, setReplacement] = useState<string | null>(null);
  const { busy, error, codeState, operate } = useRuntimeLogin(tabId, providerId, state, receive, currentIdentity);
  const helper = useAiHelperLaunch("sign-in-help-failure");
  const remote = tabId.startsWith("mesh:");
  const expired = state.login?.status === "pending" && state.login.expiresAtMs != null && state.login.expiresAtMs <= Date.now();
  const login = expired ? { ...state.login, status: "failed" as const, url: undefined, userCode: undefined, error: "This sign-in expired. Start again." } : state.login;
  const pending = login?.status === "pending";
  const serverCodeState = pending && login?.loginId && state.codeSubmission?.loginId === login.loginId ? state.codeSubmission : null;
  const localCodeState = pending && login?.loginId && codeState?.loginId === login.loginId ? codeState : null;
  const activeCodeStatus = serverCodeState?.status ?? (localCodeState?.status === "refused" ? "failed" : localCodeState?.status) ?? null;
  const codeLocked = activeCodeStatus === "submitted" || activeCodeStatus === "accepted" || activeCodeStatus === "completed" || activeCodeStatus === "uncertain";
  const uncertainReason = activeCodeStatus === "uncertain" ? (serverCodeState?.reason ?? localCodeState?.reason ?? "Code delivery is uncertain and was not replayed. Wait or cancel to start a new sign-in.") : null;
  const cardStatus: "pending" | "submitted" | "accepted" | "completed" | "uncertain" | "failed" | null =
    login?.status === "completed" || activeCodeStatus === "completed" ? "completed"
    : activeCodeStatus === "uncertain" ? "uncertain"
    : activeCodeStatus === "accepted" ? "accepted"
    : activeCodeStatus === "submitted" ? "submitted"
    : pending ? "pending"
    : login?.status === "failed" || activeCodeStatus === "failed" || error ? "failed"
    : null;
  const statusLabel = cardStatus === "completed" ? t("Completed")
    : cardStatus === "uncertain" ? t("Uncertain")
    : cardStatus === "accepted" ? t("Accepted")
    : cardStatus === "submitted" ? t("Submitted")
    : cardStatus === "pending" ? t("Pending")
    : cardStatus === "failed" ? t("Failed")
    : null;
  const provider = state.loginProviderName ?? state.agentName ?? "the agent";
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
  const rawFailure = error ?? login?.error ?? (state.state==="degraded" ? state.reason ?? undefined : undefined);
  const failure = rawFailure ? runtimeLoginErrorMessage(rawFailure) : undefined;
  const center = variant === "center";
  const openLink = (url: string) => (event: React.MouseEvent) => {
    event.preventDefault();
    void nativeBridge.openUrl(url);
  };
  const title = customTitle ?? (pending ? login.userCode ? t("Enter this code to sign in") : t("Finish signing in in your browser") : t("Sign in to {provider}", { provider }));
  const hint = customHint ?? (pending ? (login.instructions ? t(login.instructions) : undefined) ?? (login.userCode ? t("Open the sign-in page and enter the code. This tab continues on its own.")
    : t("This tab continues on its own once you are signed in.")
    )
    : state.requiredSecrets?.length ? t("Add {join} in Settings › Secrets, then check again.", { join: state.requiredSecrets.join(", ") })
    : t("Choose how to sign in. The conversation starts once you are signed in."));
  // i18n-ignore: helper tab title and description sent to daemon/agent
  const askGeneral = () => helper.launch(() => spawnAiHelper({ title: "SignIn", description: `Sign in to ${provider}`,
    task: withAiHelperContext(`Help me sign in to ${provider} for a Domios agent tab that is waiting for it. Check what it needs, guide me through it here, then confirm the tab can start. Reply in my language.`) }));

  const actions = !keyEntry && <div className={`flex flex-wrap items-center gap-2 ${center ? "justify-center" : ""}`}>
    {pending ? <>
      {/* In the dock the sign-in page is already its one filled button; the row does not repeat it. */}
      {login.url && variant !== "dock" && <a href={login.url} target="_blank" rel="noopener noreferrer" aria-label="Open sign-in page"
        className={primary} onClick={openLink(login.url)}>Open sign-in page</a>}
      {login.url && <button className={quiet} type="button" onClick={() => {
        const copyingFor=identity;
        void (async()=>{try{await navigator.clipboard.writeText(login.url!);if(copyingFor!==currentIdentity())return;setLinkCopied(true);setLinkCopyFailed(false);}catch{if(copyingFor===currentIdentity())setLinkCopyFailed(true);}})();
      }}>{linkCopied ? t("Copied") : t("Copy link")}</button>}
      {!login.url && <BusyState inline label={t("Waiting for sign-in")} className="px-1 text-[13px] text-[var(--ct-muted-fg)]" />}
      {login.url && <button className={method} type="button" disabled={busy || sentLogin === login.loginId}
        onClick={() => { void operate({ action: "notify" }).then(sent => { if (sent) setSentLogin(login.loginId); }); }}>{sentLogin === login.loginId ? t("Notification requested") : t("Send to my phone")}</button>}
      <button className={quiet} type="button" onClick={() => { if(onCancel)onCancel();else void operate({ action: "cancel" }); }}>Cancel</button>
      {state.loginChoices?.filter(choice => choice.id !== login.choice).map(choice => <button key={choice.id} type="button" className={method} disabled={busy}
        onClick={() => setReplacement(choice.id)}>{choice.label}</button>)}
    </> : !credentialRecovery && <>
      {login?.loginId && login.error && <button className={quiet} type="button" disabled={busy} onClick={() => { void operate({action:"cancel"}); }}>Cancel expired sign-in</button>}
      {state.authentication?.methods.map(entry => {
        const needsKey = entry.input === "apiKey" || Boolean(state.apiKeyMethods?.includes(entry.id));
        const takesKey = !remote && needsKey;
        const reason=remote && needsKey ? "Enter this key on the owning machine." : entry.unavailableReason;
        return <button key={entry.id} className={method} type="button" disabled={busy || !entry.available || (remote && needsKey)}
          title={reason} aria-description={reason}
          onClick={() => { if (takesKey) { setKeyMethod(entry.id); setKeyEntry(true); } else void operate({ methodId: entry.id }); }}>{entry.name}</button>;
      })}
      {state.loginChoices?.map(choice => <button key={choice.id} className={method} type="button" disabled={busy}
        onClick={() => { void operate({ method: "browser", account: choice.id }); }}>{choice.label}</button>)}
      {!declared && !state.loginChoices?.length && methods.includes("browser") && <button className={primary} type="button" disabled={busy}
        onClick={() => { void operate({ method: "browser" }); }}>Continue in browser</button>}
      {!declared && methods.includes("device") && <button className={method} type="button" disabled={busy}
        onClick={() => { void operate({ method: "device" }); }}><Monitor size={14} aria-hidden="true" />Use a code</button>}
      {!declared && !remote && methods.includes("apiKey") && <button className={method} type="button" disabled={busy}
        onClick={() => setKeyEntry(true)}><KeyRound size={14} aria-hidden="true" />Use an API key</button>}
      {!remote && state.loginTerminal && <button className={method} type="button" disabled={busy}
        onClick={() => { void operate({ action: "terminal" }); }}><SquareTerminal size={14} aria-hidden="true" />Use a terminal</button>}
    </>}
  </div>;

  const dock = variant === "dock";
  // The dock's one filled button: the harness's first sign-in that needs nothing typed.
  const firstDeclared = state.authentication?.methods.find(entry => entry.available && entry.input !== "apiKey" && !state.apiKeyMethods?.includes(entry.id));
  const firstChoice = state.loginChoices?.[0];
  const start = credentialRecovery ? { action: "recover_send_login", method: "browser" as const }
    : firstDeclared ? { methodId: firstDeclared.id }
    : firstChoice ? { method: "browser" as const, account: firstChoice.id }
    : !declared && methods.includes("browser") ? { method: "browser" as const }
    : !declared && methods.includes("device") ? { method: "device" as const } : null;
  const primaryAction: RecoveryAction | undefined = pending
    ? login.url ? { label: t("Open sign-in page"), run: () => { void nativeBridge.openUrl(login.url!); } } : undefined
    : start && !customActions && !keyEntry ? { label: t("Sign in"), loading: busy, run: () => { void operate(start); } } : undefined;

  if (runtimeSignedIn(state)) return null;

  const card = <section role="group" aria-label={t("Sign in to {provider}", { provider })} data-variant={variant}
    className={center
      ? "pointer-events-auto mx-auto flex w-full max-w-[26rem] flex-col items-center gap-3 rounded-2xl border border-[var(--ct-border)] bg-[color-mix(in_srgb,var(--ct-surface)_70%,transparent)] px-6 py-7 text-center"
      : dock ? "flex w-full flex-col gap-2.5"
      : "mx-auto mb-2 flex w-full max-w-4xl flex-col gap-2.5 rounded-xl border border-[var(--ct-border)] bg-[color-mix(in_srgb,var(--ct-surface)_70%,transparent)] px-4 py-3"}>
    {!dock && <div className={center ? "flex flex-col items-center gap-3" : "flex items-center gap-3"}>
      <span className={`flex shrink-0 items-center justify-center rounded-xl border border-[var(--ct-border)] bg-[var(--ct-bg)] text-[var(--ct-fg)] ${center ? "h-11 w-11 text-[22px]" : "h-8 w-8 text-[16px]"}`}>
        <ProviderGlyph iconSvg={iconSvg} />
      </span>
      <div className="min-w-0">
        <h3 className={`m-0 font-semibold text-[var(--ct-fg)] ${center ? "text-[15px]" : "text-[13px]"}`}>{title}</h3>
        <p className={`m-0 text-[var(--ct-muted-fg)] ${center ? "mt-1 text-[13px]" : "text-[12px]"}`}
          {...(!pending && state.requiredSecrets?.length ? { role: "status", "aria-label": t("Required credentials") } : {})}>{hint}</p>
      </div>
    </div>}

    {pending && login.userCode && <div className={`flex items-center gap-2 ${center ? "justify-center" : ""}`}>
      <output aria-label="Device code" className="select-all rounded-lg border border-[var(--ct-border)] bg-[var(--ct-bg)] px-3 py-1.5 font-mono text-xl font-semibold tracking-[0.18em] text-[var(--ct-fg)]">{login.userCode}</output>
      <button type="button" className={quiet} aria-label="Copy device code"
        onClick={() => { void navigator.clipboard.writeText(login.userCode!); setCopied(true); }}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copied ? t("Copied") : t("Copy")}
      </button>
    </div>}

    {keyEntry && !pending && <form aria-label="API key sign-in" className="flex w-full flex-wrap items-center gap-2"
      onSubmit={event => { event.preventDefault(); const key = apiKey; const methodId = keyMethod; setApiKey(""); setKeyEntry(false); setKeyMethod(undefined);
        void operate(methodId ? { methodId, apiKey: key } : { method: "apiKey", apiKey: key }); }}>
      <input type="password" aria-label="API key" autoComplete="off" spellCheck={false} placeholder="Paste your API key" autoFocus
        value={apiKey} onChange={event => setApiKey(event.target.value)} className={field} />
      <button className={primary} type="submit" disabled={busy || !apiKey.trim()}>Sign in</button>
      <button className={quiet} type="button" onClick={() => { setApiKey(""); setKeyEntry(false); setKeyMethod(undefined); }}>Cancel</button>
    </form>}

    {customActions ?? actions}
    {linkCopyFailed && <p role="status" className="text-[12px] text-[var(--ct-muted-fg)]">{t("Touch and hold the sign-in link to copy it.")}</p>}
    {pending && <p className="text-[12px] text-[var(--ct-muted-fg)]">{t("You can leave this screen. The sign-in stays open for 15 minutes.")}
      {login.expiresAtMs && ` ${t("About {minutes} minutes remaining.", {minutes: Math.max(1, Math.ceil((login.expiresAtMs - Date.now()) / 60000))})}`}</p>}
    <button type="button" className={quiet} onClick={() => {
      setCode("");
      if (!start && !login) {
        if (methods.includes("apiKey") || state.authentication?.methods.some(entry=>entry.available && entry.input==="apiKey")) setKeyEntry(true);
        else void operate({action:"replace",ownerConfirmed:true});
        return;
      }
      void operate({...start,action:"replace",ownerConfirmed:true,method:login?.method ?? start?.method ?? "browser",...(login?.choice ? {methodId:login.choice} : {})});
    }}>{t("Start again")}</button>
    {pending && replacement && <div role="group" aria-label={t("Replace the open sign-in?")}>
      <p>{t("Replace the open sign-in?")}</p>
      <button type="button" className={primary} disabled={busy} onClick={() => {
        const methodId = replacement; setReplacement(null);
        void operate({action:"replace",methodId,ownerConfirmed:true});
      }}>{t("Replace sign-in")}</button>
      <button type="button" className={quiet} onClick={() => setReplacement(null)}>{t("Keep current sign-in")}</button>
    </div>}
    {!pending && onCancel && <button className={quiet} type="button" disabled={busy} onClick={onCancel}>Cancel</button>}

    {pending && !login.userCode && (login.codeInput || state.loginCodeInput) && <form aria-label="Sign-in code" className="flex w-full items-center gap-2"
      onSubmit={event => {
        event.preventDefault();
        if (!code.trim() || busy || codeLocked) return;
        if (codeEntry.identity !== currentIdentity()) { setCode(""); return; }
        const value = code;
        const fieldEl = event.currentTarget.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]');
        if (fieldEl) fieldEl.value = "";
        setCode("");
        void operate({ action: "code", code: value }, codeEntry.identity);
      }}>
      <input type="password" aria-label="Sign-in code" value={code} autoComplete="off" spellCheck={false} disabled={busy || codeLocked}
        onChange={event => setCode(event.target.value)} placeholder="Paste a code if your browser provides one" className={field} />
      <button type="submit" className={primary} aria-label="Submit code" disabled={busy || codeLocked || !code.trim()}>{t("Check code")}</button>
    </form>}

    {/* A plain "Pending" repeats the title and its waiting dot, so it stays for assistive technology only. */}
    {statusLabel && <output aria-label="Sign-in status" data-login-status={cardStatus} className={cardStatus === "pending" ? "sr-only" : "text-[12px] text-[var(--ct-muted-fg)]"}>
      {uncertainReason ? t("Still waiting for confirmation. Wait or start again.") : activeCodeStatus === "accepted" || activeCodeStatus === "submitted" ? t("Checking your code. This may take a moment.") : statusLabel}
    </output>}

    {failure && <p role="status" className="w-full text-left text-[12px] text-[var(--ct-muted-fg)]">{t(failure)}</p>}
    {!credentialRecovery && <CredentialOwnerRecovery key={login?.loginId} tabId={tabId} providerId={providerId} loginId={login?.loginId} error={login?.error} busy={busy}
      onRecover={async()=>{if(!await operate({action:"backupCredentials",ownerConfirmed:true})) throw new Error("The saved sign-in could not be backed up. Check the sign-in error and try again.");}} />}

    {!pending && !credentialRecovery && <div className={`flex flex-wrap items-center gap-1 ${center ? "justify-center" : ""}`}>
      {onCheck && <button className={quiet} type="button" disabled={busy} onClick={state.loginChoices?.length ? () => { void operate({ action: "check" }); } : onCheck}>I already signed in</button>}
      <button className={quiet} type="button" disabled={helper.launching} onClick={askGeneral}>{helper.launching ? t("Opening…") : t("Ask the General agent")}</button>
    </div>}
  </section>;
  if (!dock) return card;
  return <RecoveryNotice needsAttention cause="auth" severity="yellow" testId="chat-sign-in" title={title} detail={hint} details={failure}
    primary={primaryAction} body={credentialRecovery && !pending && !failure && !busy ? undefined : card}
    bodyLabel={!credentialRecovery && primaryAction && !pending ? "Other ways" : undefined} bodyOpen={Boolean(pending || failure)} />;
}
