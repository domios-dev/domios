import { memo, useEffect, useRef, useState } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { Tab } from "../../lib/types";
import type { TabActivity } from "../../lib/tabActivity";
import { runtimeAccountChange, type AgentRuntimeState } from "../../lib/agentRuntimeState";
import { Button } from "../shared/Button";
import type { ChatErrorIssue } from "./chatErrorNotice";
import { ModelUnavailableCard } from "./ModelUnavailableCard";
import { BindingRepair } from "./recovery/BindingRepair";
import { useRestartTab } from "./useRestartTab";
import { useStartNewSession } from "./useStartNewSession";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { redactSecrets } from "./recovery/recoveryQueue";
import { restartRecovery } from "./recovery/restartRecovery";
import { LostTurnRecovery } from "./recovery/LostTurnRecovery";
import { RuntimeLoginActions, useReturnToWindow } from "./RuntimeLoginActions";
import { invoke } from "../../lib/bridge";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { recoverTemporaryAccess, type AccountAccessIssue, type AccountAccessKind, type AccountAccessResult } from "./prewriteAuthRefusal";
import { t, tp } from "../../i18n";

type AccountRecovery = { providerId: string; state: AgentRuntimeState; active: boolean };

/** Between checks while an account cannot be read, after the quick attempts ran out. */
const WAITING_RECHECK_MS = 30_000;

/** The chat tab's problems that no other surface owns. */
export const ChatTabRecovery = memo(function ChatTabRecovery({ tabId, tab, isActive = true, activity, restartable, composerError, onDismissError, accountRecovery, bindingSessionId, canRepair, heldElsewhere, messages, providerName, onResend }: {
  isActive?: boolean;
  tabId: string;
  tab: Tab | null | undefined;
  activity: TabActivity;
  restartable: boolean;
  composerError: ChatErrorIssue | null;
  onDismissError: (expected?: AccountAccessIssue) => void;
  accountRecovery?: AccountRecovery;
  bindingSessionId: string | null;
  canRepair: boolean;
  heldElsewhere: number;
  messages: readonly NormalizedChatMessage[];
  providerName: string;
  onResend?: (text: string) => void;
}) {
  const lastMessage: NormalizedChatMessage | undefined = messages[messages.length - 1];
  const refusedModel = lastMessage?.systemSubtype === "model_unavailable" ? lastMessage : null;
  const model = (refusedModel?.toolInput as { model?: unknown } | undefined)?.model;
  const rawTrimmed = composerError?.raw.trim() ?? "";
  const redactedRaw = rawTrimmed ? redactSecrets(rawTrimmed) : "";
  const composerRaw = redactedRaw
    && redactedRaw !== composerError?.title.trim()
    && redactedRaw !== composerError?.detail.trim()
    ? redactedRaw
    : "";
  return <>
    {restartable && activity.failure?.recovery === "restart" && <StripFailureRecovery tabId={tabId} label={activity.failure.label} />}
    <LostTurnRecovery tab={tab} messages={messages} working={activity.kind === "working"} providerName={providerName} onResend={onResend} />
    {canRepair && <BindingRepair tabId={tabId} sessionId={bindingSessionId} />}
    {refusedModel && <ModelUnavailableCard tab={tab ?? undefined} model={typeof model === "string" ? model : undefined} detail={refusedModel.content} />}
    {composerError?.access ? <AccountAccessNotice
      key={`${composerError.access.key}\0${composerError.access.startedAt}`}
      tabId={tabId} isActive={isActive} providerName={providerName} issue={composerError.access} target={accountRecovery} dismiss={onDismissError} />
      : composerError && <RecoveryNotice needsAttention key={`${tabId}\0${composerError.raw}`}
        cause="composer" severity="grey" testId="chat-composer-error"
        title={composerError.title} detail={composerError.detail} details={composerError.raw}
        bodyLabel={composerRaw ? "Details" : undefined}
        body={composerRaw ? <ComposerErrorDetails raw={composerRaw} /> : undefined}
        onDismiss={() => onDismissError()} />}
    {heldElsewhere > 0 && <RecoveryNotice needsAttention cause="held" severity="yellow" testId="chat-unowned-held"
      title={tp("{count} message from another window held for this agent", "{count} messages from another window held for this agent", heldElsewhere)} />}
  </>;
});

function AccountAccessNotice({ tabId, isActive, providerName, issue, target, dismiss }: {
  isActive: boolean;
  tabId: string;
  providerName: string;
  issue: AccountAccessIssue;
  target?: AccountRecovery;
  dismiss: (expected: AccountAccessIssue) => void;
}) {
  const [phase, setPhase] = useState<AccountAccessKind | "waiting" | "ready">(issue.kind);
  const [startedAt, setStartedAt] = useState(issue.startedAt);
  const [checking, setChecking] = useState(false);
  const previousLogin = useRef(target?.state.login?.loginId);
  const signedOut = target?.state.auth === "signedOut";
  const active = isActive && target?.active === true;
  const change = runtimeAccountChange(target?.state);
  const sawChange = useRef(false);
  const finish = useLatestCallback(() => dismiss(issue), [issue]);
  const check = useLatestCallback(async (): Promise<AccountAccessResult> => {
    if (!target?.state.loginBinding) return "stopped";
    const result = await invoke<{ access: AccountAccessResult }>("agent_runtime_login", { tabId, request: {
      action: "recheck_send_access", providerId: target.providerId, binding: target.state.loginBinding,
    } });
    return result.access;
  }, [tabId]);
  const settle = useLatestCallback((result: AccountAccessResult) => {
    if (result === "stopped") finish();
    else setPhase(result === "temporary" ? "waiting" : result);
  }, [finish]);
  useEffect(() => {
    if ((phase === "temporary" || phase === "ready") && signedOut) { setPhase("signIn"); return; }
    if (phase !== "temporary" || !active) return;
    const controller = new AbortController();
    void recoverTemporaryAccess(startedAt, controller.signal, check, () => setChecking(true)).then(result => {
      if (!controller.signal.aborted) settle(result);
    });
    return () => controller.abort();
  }, [active, check, phase, settle, signedOut, startedAt]);
  const login = target?.state.login;
  useEffect(() => {
    if (phase === "signIn" && login?.status === "completed" && login.loginId !== previousLogin.current
      && target?.state.auth === "signedIn") setPhase("ready");
  }, [login, phase, target?.state.auth]);
  const wasActive = useRef(active);
  const recheck = useLatestCallback(() => {
    void check().then(result => { if (result !== "stopped" && result !== "temporary") settle(result); }, () => {});
  }, [check]);
  // Coming back from the terminal or the internet connection is enough; nothing has to be pressed here.
  useReturnToWindow((phase === "signIn" || phase === "waiting") && active && login?.status !== "pending", () => {
    recheck();
  });
  useEffect(() => {
    const opened = active && !wasActive.current;
    wasActive.current = active;
    if (phase !== "waiting" || !active) return;
    let wasHidden = document.visibilityState === "hidden";
    if (opened && !wasHidden) recheck();
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
    const start = () => {
      stop();
      if (document.visibilityState === "hidden") return;
      timer = setInterval(recheck, WAITING_RECHECK_MS);
    };
    const onVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      if (hidden) {
        wasHidden = true;
        stop();
        return;
      }
      if (wasHidden) {
        wasHidden = false;
        recheck();
      }
      start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, phase, recheck]);
  useEffect(() => {
    if (phase !== "account") return;
    if (change) sawChange.current = true;
    else if (sawChange.current) setPhase("ready");
  }, [change, phase]);
  if (!target) return null;
  if (change) return <RuntimeLoginActions isActive={active} tabId={tabId} providerId={target.providerId} variant="dock" state={target.state} />;
  if (phase === "signIn") return <RuntimeLoginActions isActive={active} tabId={tabId} providerId={target.providerId}
    variant="dock" credentialRecovery hint={t("Sign in here or in your terminal. This tab continues when you're back, and your message is still here.")}
    state={{ ...target.state, state: "loginPending", auth: "signedOut", authAuthority: undefined,
      login: login?.status === "completed" && login.loginId === previousLogin.current ? undefined : login }} />;
  if (phase === "temporary") return checking ? <RecoveryNotice needsAttention={false} cause="composer" severity="grey"
    title={t("Checking your account")} detail={t("Your message is still here.")} busy primary={{ label: t("Cancel"), run: finish }} /> : null;
  if (phase === "waiting") return <RecoveryNotice needsAttention={false} cause="composer" severity="grey" title={t("Couldn't check your account")}
    detail={t("Domios keeps trying. Your message is still here; check the internet connection.")}
    primary={{ label: t("Try again"), run: () => { setStartedAt(performance.now()); setChecking(true); setPhase("temporary"); } }} onDismiss={finish} />;
  const availableProviderName = providerName.split(" · ")[0].trim() || t("The agent");
  if (phase === "ready") return <RecoveryNotice needsAttention={false} cause="composer" severity="grey" title={t("{provider} is available again", { provider: availableProviderName })}
    detail={t("Press Enter to send your message.")} onDismiss={finish} />;
  return <RecoveryNotice needsAttention cause="composer" severity="grey" title={t("This account can't be used here")}
    detail={t("Your message is still here. Choose another account, then send it again.")}
    primary={{ label: t("Account settings"), run: () => window.dispatchEvent(new CustomEvent("codeterm:open-panel", {
      detail: { panel: `settings:accounts:${target.providerId}` },
    })) }} onDismiss={finish} />;
}

function ComposerErrorDetails({ raw }: { raw: string }) {
  const [copyState, setCopyState] = useState("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(raw); setCopyState(t("Copied")); }
    catch { setCopyState(t("Copy was unavailable. Select the details and copy them manually.")); }
  };
  return (
    <div className="ct-recovery__details">
      <pre tabIndex={0} className="ct-recovery__raw">{raw}</pre>
      <div className="ct-recovery__details-foot">
        <Button size="compact" variant="ghost" onClick={() => { void copy(); }}>Copy</Button>
        {copyState && <p role="status" className="ct-recovery__copy-status">{copyState}</p>}
      </div>
    </div>
  );
}

/** The lowest-ranked runtime card: shows only when no more specific surface describes the same failure. */
function StripFailureRecovery({ tabId, label }: { tabId: string; label: string }) {
  const restart = useRestartTab(tabId);
  const fresh = useStartNewSession(tabId);
  return <RecoveryNotice needsAttention cause="runtime" severity="red" testId="agent-restart-recovery"
    {...restartRecovery("Restart", { title: label, detail: t("Your conversation is saved.") }, restart, fresh)} />;
}
