import { useEffect, useReducer, useRef, useState } from "react";
import { recordProductEvent } from "../../lib/productAnalytics";
import { invoke, listen } from "../../lib/bridge";
import type { AgentRuntimeStateEvent } from "../../lib/agentRuntimeState";
import type { MultiplexerState, TabBootStageEvent } from "../../lib/types";
import { firstRunGeneralTarget } from "./firstRunNavigation";
import { installAndWait, ProviderInstallError } from "../../lib/firstRunInstall";
import { missingInstallerPrerequisites } from "../../lib/providerCli";
import { authoredCause } from "../../lib/describeError";
import { firstRunTransition } from "../../lib/firstRunFlow";
import type { FirstRunConsentDecision } from "../../lib/claudeOnboardingFlow";
import type { TabRef } from "./pickerNavigation";

const START_FAILED = authoredCause("The agent could not start. Try again.");

interface PendingStart {
  stop?: () => void;
  deadline?: ReturnType<typeof setTimeout>;
  controller: AbortController;
}

export function useFirstRunStart(show: (target: TabRef) => Promise<void> | void) {
  const [phase, transition] = useReducer(firstRunTransition, "choosing");
  const busy = phase === "installing" || phase === "starting";
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedInstallProviderId, setFailedInstallProviderId] = useState<string | null>(null);
  const [failedInstallPrerequisites, setFailedInstallPrerequisites] = useState<Array<{ binary: string; hint: string }>>([]);
  const attempt = useRef<PendingStart | null>(null);
  useEffect(() => () => { attempt.current?.controller.abort(); attempt.current?.stop?.(); clearTimeout(attempt.current?.deadline); attempt.current = null; }, []);

  const onConfirm = async (
    providerId: string,
    install = false,
    consent?: FirstRunConsentDecision | null,
  ) => {
    if (attempt.current) return;
    const current: PendingStart = { controller: new AbortController() };
    attempt.current = current;
    let installingNow = install;
    transition(install ? "install" : "start");
    setError(null);
    setFailedInstallProviderId(null);
    setFailedInstallPrerequisites([]);
    setProgress(install ? "Installing…" : "Starting General agent…");
    let target: TabRef | null = null;
    const stages = new Map<string, TabBootStageEvent>();
    const fail = (reason: string, prerequisites: Array<{ binary: string; hint: string }> = []) => {
      if (attempt.current !== current) return;
      setError(reason);
      setFailedInstallProviderId(installingNow ? providerId : null);
      setFailedInstallPrerequisites(installingNow ? prerequisites : []);
      transition("failure");
      setProgress(null);
      current.stop?.();
      clearTimeout(current.deadline);
      attempt.current = null;
    };
    const settle = (event: TabBootStageEvent) => {
      if (attempt.current !== current || event.tab_id !== target?.tabId) return;
      if (event.stage === "agent_ready" || event.stage === "spawn_failed") {
        setProgress(event.stage === "agent_ready" ? "Ready" : null);
        transition(event.stage === "agent_ready" ? "ready" : "failure");
        setError(event.stage === "agent_ready" ? null : event.reason || START_FAILED);
        if (event.stage === "agent_ready") void recordProductEvent({ event_type: "onboarding_completed", event_properties: {} });
        current.stop?.();
        clearTimeout(current.deadline);
        attempt.current = null;
      }
    };
    const expectReady = () => {
      clearTimeout(current.deadline);
      current.deadline = setTimeout(() => fail(authoredCause("The agent did not answer within 5 minutes. Try again.")), 300_000);
    };
    try {
      const stopStages = await listen<TabBootStageEvent>("tab-boot-stage", ({ payload }) => {
        stages.set(payload.tab_id, payload);
        settle(payload);
      });
      current.stop = stopStages;
      const stopNotes = await listen<AgentRuntimeStateEvent>("agent-runtime-state", ({ payload }) => {
        const note = payload.state?.startupNote;
        if (!note || attempt.current !== current || payload.tab_id !== target?.tabId) return;
        // A download reports its progress, so it is never mistaken for a start that hangs.
        setProgress(note);
        expectReady();
      });
      current.stop = () => { stopStages(); stopNotes(); };
      if (attempt.current !== current) { current.stop(); return; }
      if (install) {
        await installAndWait(providerId, current.controller.signal);
        if (attempt.current !== current) return;
        installingNow = false;
        transition("installed");
        setProgress("Starting General agent…");
      }
      expectReady();
      await invoke("complete_general_agent_first_run", {
        providerId,
        ...(consent ? { consent } : {}),
      });
      const state = await invoke<MultiplexerState>("mux_get_state");
      if (attempt.current !== current) return;
      target = firstRunGeneralTarget(state);
      if (!target) throw new Error(authoredCause("The General tab did not open. Try again."));
      const tab = state.tabs[target.tabId];
      const event = stages.get(target.tabId);
      if (event) settle(event);
      if (tab.boot_stage) settle({ tab_id: tab.id, stage: tab.boot_stage, reason: tab.boot_failure_reason });
      await show(target);
    } catch (failure) {
      const prerequisites = failure instanceof ProviderInstallError
        ? missingInstallerPrerequisites(failure.status).map(({ binary, hint }) => ({ binary, hint }))
        : [];
      fail(
        failure instanceof Error ? failure.message : typeof failure === "string" ? failure : START_FAILED,
        prerequisites,
      );
    }
  };
  return { busy, phase, error, failedInstallProviderId, failedInstallPrerequisites, progress, onConfirm, onInstall: (providerId: string) => { void onConfirm(providerId, true); } };
}
