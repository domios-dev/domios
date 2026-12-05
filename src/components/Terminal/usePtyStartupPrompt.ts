import { useEffect, useRef, useState } from "react";
import { invoke, listen } from "../../lib/bridge";
import { lazyFirstTurnComposerIsLive, tabActivity } from "../../lib/tabActivity";
import { tabSessionBound } from "../../lib/tabFailure";
import type { ProviderDescriptor, Tab } from "../../lib/types";
import {
  stepPtyPromptState,
  type PtyPromptMachineState,
  type PtyPromptView,
} from "../../lib/ptyStartupPromptState";
import {
  clearPtyStartupPromptState,
  getPtyStartupPromptState,
  setPtyStartupPromptState,
  usePtyStartupPromptState,
} from "../../lib/ptyStartupPromptStore";
import { extractScreenExcerpt, type PtyScreenSnapshot } from "./PtyPromptCard";

const EMPTY_SCREEN: PtyScreenSnapshot = { excerpt: null, pid: null, capturedAtMs: null };

export function supportsPtyLaunchHandshake(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
): boolean {
  if (!tab || !tab.agent_type || tab.backing?.kind === "chat_backend") return false;
  if (descriptor) {
    return descriptor.transport === "pty" && descriptor.supports_chat_ui === true;
  }
  return tab.backing?.kind === "pty" || !tab.backing;
}

export function derivePtyPromptInputs(
  tab: Tab | null | undefined,
  descriptor: ProviderDescriptor | null | undefined,
  currentView: PtyPromptView,
  screenRevision: number,
) {
  const eligible = supportsPtyLaunchHandshake(tab, descriptor);
  const launchKey = tab?.pty_id
    ? `${tab.pty_id}:${tab.session_binding_nonce ?? tab.lifecycle_epoch ?? "0"}`
    : null;
  const currentLaunchBound = Boolean(
    tab?.agent_session_id?.trim()
    && tab.session_binding_nonce
    && tab.reported_session_binding_nonce === tab.session_binding_nonce,
  );
  const sessionReady = Boolean(
    tab
    && !tab.frozen
    && (tab.boot_stage === "agent_ready"
      || tab.boot_stage === "pty_reattached"
      || lazyFirstTurnComposerIsLive(tab)
      || (currentLaunchBound && !tab.agent_booting && tab.boot_stage !== "awaiting_owner_prompt")
      || (tabSessionBound(tab) && !tab.agent_booting && !tab.boot_stage)),
  );
  const launchFailed = tab?.boot_stage === "spawn_failed";
  const activity = tabActivity(tab);
  const launching = !sessionReady && !launchFailed && (
    activity.launching
    || tab?.agent_booting === true
    || tab?.boot_stage === "launch_binding_unconfirmed"
    || tab?.boot_stage === "launch_deadline_elapsed"
    || tab?.boot_stage === "awaiting_owner_prompt"
    || Boolean(tab?.pty_id && tab.agent_type)
  );

  const hasTerminalPendingPrompt = Boolean(
    tab?.pending_prompt
    && (tab.pending_prompt_kind === "provider" || tab.pending_prompt_kind === "directory_trust"),
  );
  const promptBound = Boolean(
    tab
    && !tab.frozen
    && (hasTerminalPendingPrompt
      || tab.boot_stage === "awaiting_owner_prompt"
      || tab.agent_state?.state === "question"),
  );
  const knownPrompt = Boolean(
    hasTerminalPendingPrompt
    && tab?.pending_prompt
    && tab.pending_prompt.options.length > 0
    && tab.pending_prompt.multi_select !== true,
  );

  return {
    supportsPtyLaunchHandshake: eligible,
    launchKey,
    sessionReady,
    launchFailed,
    launching,
    promptBound,
    promptPublished: hasTerminalPendingPrompt,
    knownPrompt,
    screenRevision,
    currentView,
    frozen: tab?.frozen === true,
    providerName: descriptor?.display_name ?? tab?.agent_type ?? "The agent",
  };
}

/**
 * Drives the per-tab PTY startup/mid-session prompt state machine from real
 * backend events and bounded deadlines (1.5s stability, 90s no-progress timeout).
 */
export function usePtyStartupPromptController({
  tabId,
  tab,
  descriptor,
  currentView,
  onAutoSwitchView,
}: {
  tabId: string;
  tab: Tab | null | undefined;
  descriptor: ProviderDescriptor | null | undefined;
  currentView: PtyPromptView;
  onAutoSwitchView: (next: PtyPromptView) => void;
}): PtyPromptMachineState {
  const [screenRevision, setScreenRevision] = useState(0);
  const [clockTick, setClockTick] = useState(0);
  const onAutoSwitchRef = useRef(onAutoSwitchView);
  onAutoSwitchRef.current = onAutoSwitchView;

  // Listen to backend throttled startup screen-progress events so screen activity
  // is tracked even while viewing Chat (when xterm is detached).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ tab_id: string; pty_id?: string; at_ms?: number }>("tab-screen-progress", (event) => {
      if (event.payload.tab_id !== tabId) return;
      setScreenRevision((rev) => rev + 1);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [tabId]);

  const input = derivePtyPromptInputs(tab, descriptor, currentView, screenRevision);
  const eligible = input.supportsPtyLaunchHandshake;
  const launchKey = input.launchKey;
  const sessionReady = input.sessionReady;
  const launchFailed = input.launchFailed;
  const launching = input.launching;
  const promptBound = input.promptBound;
  const promptPublished = input.promptPublished;
  const knownPrompt = input.knownPrompt;
  const frozen = input.frozen;
  const providerName = input.providerName;

  useEffect(() => {
    const prev = getPtyStartupPromptState(tabId);
    const nowMs = Date.now();
    const step = stepPtyPromptState(
      prev,
      {
        supportsPtyLaunchHandshake: eligible,
        launchKey,
        sessionReady,
        launchFailed,
        launching,
        promptBound,
        promptPublished,
        knownPrompt,
        screenRevision,
        currentView,
        frozen,
        providerName,
      },
      nowMs,
    );
    setPtyStartupPromptState(tabId, step.state);
    if (step.switchView) {
      onAutoSwitchRef.current(step.switchView);
    }
    if (step.nextWakeAtMs !== null) {
      const delay = Math.max(16, step.nextWakeAtMs - nowMs);
      const timer = window.setTimeout(() => setClockTick((tick) => tick + 1), delay);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [
    tabId,
    eligible,
    launchKey,
    sessionReady,
    launchFailed,
    launching,
    promptBound,
    promptPublished,
    knownPrompt,
    screenRevision,
    currentView,
    frozen,
    providerName,
    clockTick,
  ]);

  useEffect(() => () => clearPtyStartupPromptState(tabId), [tabId]);

  return usePtyStartupPromptState(tabId);
}

/** Lazily fetches clean rendered terminal screen lines + child PID only when a chat card needs them. */
export function usePtyPromptScreenSnapshot(
  tabId: string | null | undefined,
  enabled: boolean,
  refreshKey: string | number,
): PtyScreenSnapshot {
  const [snapshot, setSnapshot] = useState<PtyScreenSnapshot>(EMPTY_SCREEN);

  useEffect(() => {
    if (!tabId || !enabled) return;
    let cancelled = false;
    void invoke<{ text: string; pid: number | null }>("get_tab_screen_info", { tabId })
      .then((info) => {
        if (cancelled) return;
        setSnapshot({
          excerpt: extractScreenExcerpt(info?.text ?? ""),
          pid: typeof info?.pid === "number" ? info.pid : null,
          capturedAtMs: Date.now(),
        });
      })
      .catch(() => {
        if (!cancelled) setSnapshot((prev) => prev.capturedAtMs ? prev : { ...EMPTY_SCREEN, capturedAtMs: Date.now() });
      });
    return () => {
      cancelled = true;
    };
  }, [tabId, enabled, refreshKey]);

  return enabled ? snapshot : EMPTY_SCREEN;
}
