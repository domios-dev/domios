import {clearResetCreditsForTab} from "../Usage/resetCreditsModel";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { invoke, listen } from "../../lib/bridge";
import {
  beginRuntimeRetry, promptDetailFor, type RuntimePromptDetail, runtimeRetryFailed, runtimeViewFromEvent, runtimeStateFromSnapshot,
  shareRuntimeState, type AgentRuntimeState, type AgentRuntimeStateEvent,
} from "../../lib/agentRuntimeState";

import { sameJson } from "../../lib/sameJson";
import type { AgentRuntimeQuestion } from "../../lib/agentRuntimeQuestions";

const EMPTY_QUESTIONS: AgentRuntimeQuestion[] = [];

export function useAgentRuntimeState(tabId: string, nonce: string | null, snapshot?: AgentRuntimeState | null, snapshotQuestions: AgentRuntimeQuestion[] = EMPTY_QUESTIONS, promptRequestId: string | null = null, frozen = false) {
  const key = JSON.stringify([tabId, nonce]);
  const [record, setRecord] = useState(() => ({ key, state: runtimeStateFromSnapshot(null, snapshot), questions: snapshotQuestions }));
  const current = useRef(record);
  const revision = useRef(0);
  const generation = useRef(0);
  // A refetched snapshot that says the same must not replay over a newer live event.
  const heldSnapshot = useRef<AgentRuntimeState | null>(snapshot ?? null);
  heldSnapshot.current = shareRuntimeState(heldSnapshot.current, snapshot ?? null);
  const stableSnapshot = heldSnapshot.current;
  const heldQuestions = useRef(snapshotQuestions);
  if (!sameJson(heldQuestions.current, snapshotQuestions)) heldQuestions.current = snapshotQuestions;
  const stableQuestions = heldQuestions.current;
  const pending = useRef(false);
  const publish = (state: AgentRuntimeState | null) => {
    current.current = { key, state, questions: current.current.key === key ? current.current.questions : stableQuestions };
    setRecord(current.current);
  };

  useEffect(() => {
    revision.current++;
    const previous = current.current.key === key ? current.current.state : null;
    const state = shareRuntimeState(previous, frozen && !stableSnapshot ? null : runtimeStateFromSnapshot(previous, stableSnapshot));
    if (state?.auth === "signedOut") clearResetCreditsForTab(tabId);
    if (current.current.key === key && current.current.state === state && current.current.questions === stableQuestions) return;
    current.current = { key, state, questions: stableQuestions };
    setRecord(current.current);
  }, [key, stableSnapshot, stableQuestions, tabId, frozen]);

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
      current.current = { ...next, state: shareRuntimeState(current.current.state, next.state), key };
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

  const effectiveQuestions = record.key === key ? record.questions : stableQuestions;
  const effectiveState = record.key === key ? (frozen && !snapshot ? null : record.state) : runtimeStateFromSnapshot(null, snapshot);
  const heldDetail = useRef<RuntimePromptDetail | null>(null);
  const promptDetail = promptDetailFor(promptRequestId, effectiveState?.pendingPromptDetail, heldDetail.current);
  heldDetail.current = promptDetail;
  return useMemo(() => ({ questions: effectiveQuestions, state: effectiveState, promptDetail, retry }), [effectiveQuestions, effectiveState, promptDetail, retry]);
}
