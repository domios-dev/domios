import type { BrowserRuntimeInstallEvent } from "./browserRuntime";
import type { AppRuntimeInstallEvent } from "./appRuntimeInstall";
import { baseDaemonTransport } from "./daemonBootstrap";
import { createPeerStreamBackoff, type PeerStreamBackoffOptions } from "./peerStreamBackoff";
import {
  createRemoteChannelRecovery,
  createSilenceDeadline,
  parkStalledConnection,
  REMOTE_SILENCE_TIMEOUT_MS,
  streamResponseFailureReason,
  type SilenceDeadline,
  type SilenceDeadlineScheduler,
} from "./remoteChannelRecovery";
import type { TransportClient } from "./transportClient";
import type { TabStatus } from "./types";
import type { CommittedPlanChange } from "../../gen/CommittedPlanChange";
import type {
  WorkspaceAppMessageEvent,
  WorkspaceAppPlacementEvent,
  WorkspaceAppOpenLinkEvent,
  WorkspaceAppUpdatedEvent,
  WorkspaceAppsChangedEvent,
} from "./workspaceAppsTypes";

export type PeerEvent =
  | { type: "reconcile"; streamId?: string }
  | { type: "invalidate" }
  | { type: "tab-status-changed"; data: { tab_id: string; status: TabStatus } }
  | { type: "chat-send-status"; data: { tab_id: string } }
  | { type: "chat-send-queue-changed"; data: { tab_id: string } }
  | { type: "plan-changed"; data: CommittedPlanChange }
  | { type: "plans-loaded" }
  | { type: "cron-run-finished" }
  | { type: "mux-state-changed"; data: { generation?: number } }
  | { type: "config-changed" }
  | { type: "appearance-committed"; data: { event: string; machine: string; proposal: string | null; undo: boolean } }
  | { type: "workspace-apps-changed"; data: WorkspaceAppsChangedEvent }
  | { type: "workspace-app-updated"; data: WorkspaceAppUpdatedEvent }
  | { type: "workspace-app-message"; data: WorkspaceAppMessageEvent }
  | { type: "workspace-app-placement"; data: WorkspaceAppPlacementEvent }
  | { type: "workspace-app-open-link"; data: WorkspaceAppOpenLinkEvent }
  | { type: "app-runtime-install"; data: AppRuntimeInstallEvent }
  | { type: "browser-runtime-install"; data: BrowserRuntimeInstallEvent }
  | {
      type: "provider-cli-started" | "provider-cli-completed" | "provider-cli-update-available";
      data: { provider: string; tab_id?: string; operation?: string; summary?: string; success?: boolean };
    };

interface Cursor { boot: string; seq: number }
type Listener = (event: PeerEvent) => void;

export interface PeerEventRailOptions extends PeerStreamBackoffOptions {
  scheduler?: SilenceDeadlineScheduler;
  refreshCredentials?: (peerId: string) => Promise<void> | void;
}

const defaultRetryScheduler: SilenceDeadlineScheduler = {
  schedule(callback, timeoutMs) {
    const timer = setTimeout(callback, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export type PeerRailBackoffMode = "refusal" | "transport";

export function peerRailBackoffMode(end: { reason: string; status?: number }): PeerRailBackoffMode {
  if (end.reason === "http") {
    const status = end.status ?? 0;
    if (status === 401 || status === 403 || status === 426) return "refusal";
  }
  return "transport";
}

function openPeerLink(
  peerId: string,
  link: string,
  publish: Listener,
  transport: () => TransportClient,
  options: PeerEventRailOptions = {},
  onStreamClosed?: () => void,
) {
  const recovery = createRemoteChannelRecovery<Cursor>({
    channel: "control",
    advanced: (previous, next) => !previous || previous.boot !== next.boot || previous.seq < next.seq,
  });
  const backoff = createPeerStreamBackoff(options);
  const scheduler = options.scheduler ?? defaultRetryScheduler;
  const now = options.now ?? (() => Date.now());
  let controller: AbortController | undefined;
  let activeDeadline: SilenceDeadline | undefined;
  let activeAdmitted = false;
  let activeReplaying = true;
  let lastActivityAt = 0;
  let retryTimer: unknown | null = null;
  let refreshInFlight = false;
  let blockedByRefusal = false;
  let closed = false;

  const clearRetryTimer = () => {
    if (retryTimer === null) return;
    scheduler.cancel(retryTimer);
    retryTimer = null;
  };

  const scheduleRetry = (delayMs: number, shouldRefresh: boolean) => {
    if (closed || retryTimer !== null) return;
    retryTimer = scheduler.schedule(() => {
      retryTimer = null;
      if (closed || !recovery.isAwaitingSignal()) return;
      const remaining = backoff.remainingMs();
      if (remaining > 0) {
        scheduleRetry(remaining, shouldRefresh);
        return;
      }
      if (shouldRefresh && options.refreshCredentials && !refreshInFlight) {
        refreshInFlight = true;
        void Promise.resolve(options.refreshCredentials(peerId))
          .catch(() => {})
          .finally(() => {
            refreshInFlight = false;
            if (!closed && recovery.isAwaitingSignal()) {
              const postRemaining = backoff.remainingMs();
              if (postRemaining > 0) scheduleRetry(postRemaining, false);
              else connect();
            }
          });
        return;
      }
      connect();
    }, Math.max(0, delayMs));
  };

  const connect = () => {
    if (closed) return;
    clearRetryTimer();
    const active = new AbortController();
    controller = active;
    const generation = recovery.beginConnection();
    const params = new URLSearchParams({ peer: peerId, path: "/api/events/stream", scope: "peer", link });
    const cursor = recovery.currentCursor();
    if (cursor) params.set("since", `${cursor.boot}:${cursor.seq}`);
    activeReplaying = true;
    activeAdmitted = false;
    lastActivityAt = now();
    const deadline = createSilenceDeadline(recovery, generation, active, undefined, scheduler, () => {
      if (closed) return;
      if (activeAdmitted || !activeReplaying) publish({ type: "invalidate" });
      else onStreamClosed?.();
      blockedByRefusal = false;
      const step = backoff.recordRefusal();
      scheduleRetry(step.delayMs, false);
    });
    activeDeadline = deadline;

    deadline.arm();
    transport().subscribe(`/api/mesh/relay-stream?${params}`, (_name, raw) => {
      if (active.signal.aborted || !recovery.isCurrent(generation) || !raw || typeof raw !== "object") return;
      lastActivityAt = now();
      const frame = raw as {
        event_type?: string;
        boot?: string;
        seq?: number;
        stream_id?: string;
        data?: unknown;
      };
      if (frame.event_type === "peer-replay-complete") {
        if (!activeReplaying) return;
        if (typeof frame.boot === "string" && typeof frame.seq === "number") {
          recovery.noteProgress(generation, { boot: frame.boot, seq: frame.seq });
        }
        backoff.reset();
        blockedByRefusal = false;
        activeReplaying = false;
        const streamId =
          typeof frame.stream_id === "string" && frame.stream_id ? frame.stream_id : undefined;
        publish(streamId ? { type: "reconcile", streamId } : { type: "reconcile" });
        return;
      }
      if (frame.event_type === "overflow") {
        const reset = frame.data as { boot?: string; next_seq?: number } | null;
        if (typeof reset?.boot === "string" && typeof reset.next_seq === "number") {
          recovery.noteProgress(generation, { boot: reset.boot, seq: reset.next_seq - 1 });
        }
        backoff.reset();
        blockedByRefusal = false;
        if (!activeReplaying) publish({ type: "reconcile" });
        return;
      }
      if (typeof frame.boot !== "string" || typeof frame.seq !== "number"
        || !recovery.noteProgress(generation, { boot: frame.boot, seq: frame.seq })) return;
      backoff.reset();
      blockedByRefusal = false;
      if (activeReplaying) return;
      if (frame.event_type === "mux-state-changed") {
        const generation = (frame.data as { generation?: unknown } | null)?.generation;
        publish({ type: "mux-state-changed", data: typeof generation === "number" ? { generation } : {} });
      }
      if (frame.event_type === "tab-status-changed") {
        const data = frame.data as { tab_id?: string; status?: TabStatus } | null;
        if (data && typeof data.tab_id === "string" && typeof data.status === "string") {
          publish({ type: "tab-status-changed", data: { tab_id: data.tab_id, status: data.status } });
        }
      }
      if (frame.event_type === "chat-send-status" || frame.event_type === "chat-send-queue-changed") {
        const data = frame.data as { tab_id?: unknown } | null;
        if (typeof data?.tab_id === "string") {
          publish({ type: frame.event_type, data: { tab_id: data.tab_id } });
        }
      }
      if (frame.event_type === "plan-changed") {
        const data = frame.data as Partial<CommittedPlanChange> | null;
        if (typeof data?.plan_id === "string" && typeof data.revision === "string"
          && typeof data.previous_revision === "string" && typeof data.reset === "boolean"
          && typeof data.deleted === "boolean" && Array.isArray(data.task_ids)
          && data.task_ids.every(id => typeof id === "string")) {
          publish({ type: "plan-changed", data: data as CommittedPlanChange });
        }
      }
      if (frame.event_type === "plans-loaded") publish({ type: "plans-loaded" });
      if (frame.event_type === "cron-run-finished") publish({ type: "cron-run-finished" });
      if (frame.event_type === "config-changed") publish({ type: "config-changed" });
      if (frame.event_type === "appearance-committed") {
        const data = frame.data as { event?: unknown; machine?: unknown; proposal?: unknown; undo?: unknown } | null;
        if (typeof data?.machine === "string") {
          publish({
            type: "appearance-committed",
            data: {
              event: typeof data.event === "string" ? data.event : "",
              machine: data.machine,
              proposal: typeof data.proposal === "string" ? data.proposal : null,
              undo: data.undo === true,
            },
          });
        }
      }
      if (frame.event_type === "workspace-apps-changed") {
        const data = frame.data as { workspace_id?: unknown } | null;
        publish({
          type: "workspace-apps-changed",
          data: typeof data?.workspace_id === "string" ? { workspace_id: data.workspace_id } : {},
        });
      }
      if (frame.event_type === "workspace-app-updated") {
        const data = frame.data as Partial<WorkspaceAppUpdatedEvent> | null;
        if (typeof data?.app_id === "string" && typeof data.revision === "number") {
          publish({ type: "workspace-app-updated", data: data as WorkspaceAppUpdatedEvent });
        }
      }
      if (frame.event_type === "workspace-app-message") {
        const data = frame.data as Partial<WorkspaceAppMessageEvent> | null;
        if (typeof data?.app_id === "string") {
          publish({
            type: "workspace-app-message",
            data: {
              ...(typeof data.delivery_id === "string" ? { delivery_id: data.delivery_id } : {}),
              app_id: data.app_id,
              workspace_id: typeof data.workspace_id === "string" ? data.workspace_id : "",
              handle: typeof data.handle === "string" ? data.handle : null,
              sender_tab_id: typeof data.sender_tab_id === "string" ? data.sender_tab_id : null,
              sender_tab_title: typeof data.sender_tab_title === "string" ? data.sender_tab_title : null,
              payload: data.payload,
            },
          });
        }
      }
      if (frame.event_type === "workspace-app-placement") {
        const data = frame.data as Partial<WorkspaceAppPlacementEvent> | null;
        if (
          typeof data?.app_id === "string" &&
          (data.action === "dock" || data.action === "undock" || data.action === "focus")
        ) {
          publish({
            type: "workspace-app-placement",
            data: {
              ...(typeof data.request_id === "string" ? { request_id: data.request_id } : {}),
              ...(typeof data.target_host_id === "string"
                ? { target_host_id: data.target_host_id }
                : {}),
              action: data.action,
              app_id: data.app_id,
              workspace_id: typeof data.workspace_id === "string" ? data.workspace_id : "",
              zone: data.zone ?? null,
              target: data.target ?? null,
              actor: data.actor === "owner" ? "owner" : "agent",
              caller_tab_id: typeof data.caller_tab_id === "string" ? data.caller_tab_id : null,
              reopen_collapsed: data.reopen_collapsed === true,
              ts: typeof data.ts === "number" ? data.ts : undefined,
              peerId,
            },
          });
        }
      }
      if (frame.event_type === "workspace-app-open-link") {
        const data = frame.data as Partial<WorkspaceAppOpenLinkEvent> | null;
        if (
          typeof data?.app_id === "string"
          && typeof data.delivery_id === "string"
          && data.instance
          && typeof data.instance === "object"
        ) {
          publish({
            type: "workspace-app-open-link",
            data: {
              delivery_id: data.delivery_id,
              app_id: data.app_id,
              workspace_id: typeof data.workspace_id === "string" ? data.workspace_id : "",
              slug: typeof data.slug === "string" ? data.slug : "",
              reused: data.reused === true,
              focus: data.focus === true,
              handle: typeof data.handle === "string" ? data.handle : "open",
              object: typeof data.object === "string" ? data.object : "",
              sender_tab_id: typeof data.sender_tab_id === "string" ? data.sender_tab_id : null,
              sender_tab_title: typeof data.sender_tab_title === "string" ? data.sender_tab_title : null,
              payload: data.payload,
              instance: data.instance,
            },
          });
        }
      }
      if (frame.event_type === "browser-runtime-install") {
        const data = frame.data as Partial<BrowserRuntimeInstallEvent> | null;
        if (typeof data?.operation_id === "string" && typeof data.phase === "string") {
          publish({ type: "browser-runtime-install", data: data as BrowserRuntimeInstallEvent });
        }
      }
      if (frame.event_type === "app-runtime-install") {
        const data = frame.data as Partial<AppRuntimeInstallEvent> | null;
        if (typeof data?.operation_id === "string" && typeof data.phase === "string" && data.runtime === "node") {
          publish({ type: "app-runtime-install", data: data as AppRuntimeInstallEvent });
        }
      }
      if (
        frame.event_type === "provider-cli-started"
        || frame.event_type === "provider-cli-completed"
        || frame.event_type === "provider-cli-update-available"
      ) {
        const data = frame.data as { provider?: unknown; tab_id?: unknown; operation?: unknown; summary?: unknown; success?: unknown } | null;
        if (typeof data?.provider === "string" && data.provider) {
          publish({
            type: frame.event_type,
            data: {
              provider: data.provider,
              ...(typeof data.tab_id === "string" ? { tab_id: data.tab_id } : {}),
              ...(typeof data.operation === "string" ? { operation: data.operation } : {}),
              ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
              ...(typeof data.success === "boolean" ? { success: data.success } : {}),
            },
          });
        }
      }
    }, {
      raw: true,
      signal: active.signal,
      onStarting: () => { lastActivityAt = now(); deadline.clear(); },
      onReady: () => { activeAdmitted = true; activeReplaying = true; lastActivityAt = now(); deadline.arm(); },
      onActivity: () => { lastActivityAt = now(); deadline.arm(); },
      onEnd(end) {
        deadline.clear();
        if (!recovery.isCurrent(generation) || active.signal.aborted) return;
        const reason = end.reason === "http" ? streamResponseFailureReason(end.status ?? 500)
          : end.reason === "eof" ? "eof" : "error";
        const decision = recovery.handleStreamEnd(generation, reason);
        if (decision === "reconnect") {
          onStreamClosed?.();
          connect();
          return;
        }
        if (activeAdmitted || !activeReplaying) publish({ type: "invalidate" });
        else onStreamClosed?.();
        if (decision === "wait") {
          const mode = peerRailBackoffMode(end);
          const step = backoff.recordRefusal(end.retryAfterMs);
          if (mode === "refusal") {
            blockedByRefusal = true;
            scheduleRetry(step.delayMs, step.shouldRefresh);
          } else {
            blockedByRefusal = false;
            const shouldRefresh = end.reason === "http" && end.status === 503 ? step.shouldRefresh : false;
            scheduleRetry(step.delayMs, shouldRefresh);
          }
        }
      },
    });
  };
  return {
    connect,
    resume(resumeOptions?: { wake?: boolean }): boolean {
      if (closed) return false;
      if (!recovery.isAwaitingSignal()) {
        if (
          resumeOptions?.wake
          && controller
          && !controller.signal.aborted
          && now() - lastActivityAt >= REMOTE_SILENCE_TIMEOUT_MS
        ) {
          activeDeadline?.clear();
          if (parkStalledConnection(recovery, recovery.generation(), controller)) {
            if (activeAdmitted || !activeReplaying) publish({ type: "invalidate" });
            else onStreamClosed?.();
            backoff.reset();
            blockedByRefusal = false;
            clearRetryTimer();
            connect();
            return true;
          }
        }
        return false;
      }
      if (resumeOptions?.wake && !blockedByRefusal) {
        backoff.reset();
        clearRetryTimer();
        connect();
        return true;
      }
      const remaining = backoff.remainingMs();
      if (remaining > 0) {
        scheduleRetry(remaining, false);
        return false;
      }
      connect();
      return true;
    },
    close() {
      closed = true;
      activeDeadline?.clear();
      clearRetryTimer();
      recovery.dispose();
      controller?.abort();
    },
  };
}

export function createPeerEventRail(transport = baseDaemonTransport, options: PeerEventRailOptions = {}) {
  const observers = new Map<string, Set<Listener>>();
  const streamIds = new Map<string, string>();
  const links = new Map<string, {
    link: string;
    listeners: Set<Listener>;
    stream: ReturnType<typeof openPeerLink>;
  }>();
  return {
    subscribe(peerId: string, link: string, listener: Listener): () => void {
      let current = links.get(peerId);
      if (current?.link !== link) {
        current?.stream.close();
        streamIds.delete(peerId);
        const listeners = new Set([listener]);
        const stream = openPeerLink(peerId, link, event => {
          if (event.type === "reconcile" && event.streamId) {
            streamIds.set(peerId, event.streamId);
          } else if (event.type === "invalidate") {
            streamIds.delete(peerId);
          }
          for (const receive of listeners) receive(event);
          for (const receive of observers.get(peerId) ?? []) receive(event);
        }, transport, options, () => { streamIds.delete(peerId); });
        current = { link, listeners, stream };
        links.set(peerId, current);
        stream.connect();
      } else current.listeners.add(listener);
      const record = current;
      return () => {
        record.listeners.delete(listener);
        if (!record.listeners.size && links.get(peerId) === record) {
          links.delete(peerId);
          streamIds.delete(peerId);
          record.stream.close();
        }
      };
    },
    observe(peerId: string, listener: Listener): () => void {
      const listeners = observers.get(peerId) ?? new Set();
      listeners.add(listener);
      observers.set(peerId, listeners);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) observers.delete(peerId);
      };
    },
    currentStreamId(peerId: string): string | null {
      return streamIds.get(peerId) ?? null;
    },
    resume(peerId: string, resumeOptions?: { wake?: boolean }): boolean {
      return links.get(peerId)?.stream.resume(resumeOptions) ?? false;
    },
  };
}

export const peerEventRail = createPeerEventRail(baseDaemonTransport, {
  refreshCredentials: () => baseDaemonTransport().localJson("GET", "/api/mesh/peers").then(() => undefined, () => undefined),
});
