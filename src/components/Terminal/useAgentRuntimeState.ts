import {clearResetCreditsForTab} from "../Usage/resetCreditsModel";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { invoke, listen } from "../../lib/bridge";
import {
  beginRuntimeRetry, runtimeRetryFailed, runtimeViewFromEvent, runtimeStateFromSnapshot,
  type AgentRuntimeState, type AgentRuntimeStateEvent,
} from "../../lib/agentRuntimeState";

import type { AgentRuntimeQuestion } from "../../lib/agentRuntimeQuestions";

const EMPTY_QUESTIONS: AgentRuntimeQuestion[] = [];

export function useAgentRuntimeState(tabId: string, nonce: string | null, snapshot?: AgentRuntimeState | null, snapshotQuestions: AgentRuntimeQuestion[] = EMPTY_QUESTIONS) {
  const key = JSON.stringify([tabId, nonce]);
  const [record, setRecord] = useState(() => ({ key, state: runtimeStateFromSnapshot(null, snapshot), questions: snapshotQuestions }));
  const current = useRef(record);
  const revision = useRef(0);
  const generation = useRef(0);
  const snapshotControls = snapshot?.controls;
  const snapshotAuthentication = snapshot?.authentication;
  const snapshotAuth = snapshot?.auth;
  const snapshotAuthAuthority = snapshot?.authAuthority;
  const snapshotLogin = snapshot?.login;
  const snapshotLoginBinding = snapshot?.loginBinding;
  const snapshotLoginCodeInput = snapshot?.loginCodeInput;
  const snapshotCodeSubmission = snapshot?.codeSubmission;
  const snapshotPreferredLoginMethod = snapshot?.preferredLoginMethod;
  const snapshotLoginChoices = snapshot?.loginChoices;
  const snapshotLoginMethods = snapshot?.loginMethods;
  const snapshotLoginProviderName = snapshot?.loginProviderName;
  const snapshotLoginTerminal = snapshot?.loginTerminal;
  const snapshotApiKeyMethods = snapshot?.apiKeyMethods;
  const snapshotState = snapshot?.state;
  const snapshotEpoch = snapshot?.epoch;
  const snapshotReason = snapshot?.reason;
  const snapshotFailureCode = snapshot?.failureCode;
  const snapshotStartedAt = snapshot?.active_turn_started_at_ms;
  const snapshotDuration = snapshot?.last_turn_duration_ms;
  const snapshotHistory = snapshot?.history;
  const snapshotHistoryPages = snapshot?.historyPages;
  const snapshotHistoryError = snapshot?.historyError;
  const snapshotAutoRestart = snapshot?.autoRestart;
  const snapshotRestoreState = snapshot?.restoreState;
  const snapshotStoreMismatch = snapshot?.storeMismatch;
  const pending = useRef(false);
  const publish = (state: AgentRuntimeState | null) => {
    current.current = { key, state, questions: current.current.key === key ? current.current.questions : snapshotQuestions };
    setRecord(current.current);
  };

  useEffect(() => {
    revision.current++;
    const next = snapshotState !== undefined && snapshotEpoch !== undefined
      ? { controls:snapshotControls, authentication:snapshotAuthentication, state: snapshotState, epoch: snapshotEpoch, reason: snapshotReason, failureCode: snapshotFailureCode, auth:snapshotAuth, authAuthority:snapshotAuthAuthority, login:snapshotLogin, loginBinding:snapshotLoginBinding, loginCodeInput:snapshotLoginCodeInput, codeSubmission:snapshotCodeSubmission, preferredLoginMethod:snapshotPreferredLoginMethod, loginChoices:snapshotLoginChoices, loginMethods:snapshotLoginMethods, loginProviderName:snapshotLoginProviderName, loginTerminal:snapshotLoginTerminal, apiKeyMethods:snapshotApiKeyMethods,
        active_turn_started_at_ms: snapshotStartedAt, last_turn_duration_ms: snapshotDuration,
        history: snapshotHistory, historyPages: snapshotHistoryPages, historyError: snapshotHistoryError,
        autoRestart: snapshotAutoRestart, restoreState: snapshotRestoreState, storeMismatch: snapshotStoreMismatch } : null;
    const state = runtimeStateFromSnapshot(current.current.key === key ? current.current.state : null, next);
    if (state?.auth === "signedOut") clearResetCreditsForTab(tabId);
    if (current.current.key === key && current.current.state === state && current.current.questions === snapshotQuestions) return;
    current.current = { key, state, questions: snapshotQuestions };
    setRecord(current.current);
  }, [key, snapshotControls, snapshotAuthentication, snapshotState, snapshotEpoch, snapshotReason, snapshotFailureCode, snapshotStartedAt, snapshotDuration, snapshotHistory, snapshotHistoryPages, snapshotHistoryError, snapshotAutoRestart, snapshotRestoreState, snapshotStoreMismatch, snapshotQuestions, snapshotAuth, snapshotAuthAuthority, snapshotLogin, snapshotLoginBinding, snapshotLoginCodeInput, snapshotCodeSubmission, snapshotPreferredLoginMethod, snapshotLoginChoices, snapshotLoginMethods, snapshotLoginProviderName, snapshotLoginTerminal, snapshotApiKeyMethods, tabId]);

  useEffect(() => {
    generation.current++;
    pending.current = false;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const eventName = tabId.startsWith("mesh:") ? `agent-runtime-state:${tabId}` : "agent-runtime-state";
    void listen<AgentRuntimeStateEvent>(eventName, ({ payload }) => {
      if (disposed) return;
      const next = runtimeViewFromEvent(current.current, { tabId, nonce }, payload);
      if (next === current.current) return;
      if (next.state?.auth === "signedOut") clearResetCreditsForTab(tabId);
      revision.current++;
      current.current = { ...next, key };
      setRecord(current.current);
    }).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch((error: unknown) => {
      if (disposed || !current.current.state) return;
      revision.current++;
      const state = { ...current.current.state, state: "degraded" as const,
        reason: error instanceof Error ? error.message : String(error) };
      current.current = { ...current.current, key, state };
      setRecord(current.current);
    });
    return () => { disposed = true; generation.current++; revision.current++; unlisten?.(); };
  }, [key, tabId, nonce]);

  const retry = useLatestCallback(async () => {
    if (pending.current || current.current.key !== key) return;
    const state = beginRuntimeRetry(current.current.state);
    if (state === current.current.state) return;
    pending.current = true;
    publish(state);
    const startedRevision = revision.current;
    const startedGeneration = generation.current;
    const ownsRequest = () => current.current.key === key && generation.current === startedGeneration;
    const canSettle = () => ownsRequest() && (revision.current === startedRevision || current.current.state?.state === "loading");
    try {
      const result = await invoke<AgentRuntimeState>("agent_runtime_retry", { tabId });
      if (canSettle()) {
        publish(runtimeStateFromSnapshot(current.current.state, result));
      }
    } catch (error) {
      if (canSettle()) {
        publish(runtimeRetryFailed(current.current.state, error instanceof Error ? error.message : String(error)));
      }
    } finally {
      if (ownsRequest()) pending.current = false;
    }
  }, [tabId]);

  const effectiveQuestions = record.key === key ? record.questions : snapshotQuestions;
  const effectiveState = record.key === key ? record.state : runtimeStateFromSnapshot(null, snapshot);
  return useMemo(() => ({ questions: effectiveQuestions, state: effectiveState, retry }), [effectiveQuestions, effectiveState, retry]);
}
