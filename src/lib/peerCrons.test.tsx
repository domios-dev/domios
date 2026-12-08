import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { peerEventRail, type PeerEvent } from "./peerEventRail";
import { TransportError, type TransportClient } from "./transportClient";
import type { CronJob } from "./types";
import { cronSelectionStore } from "../components/Cron/cronSelectionStore";
import {
  __resetPeerCronsStoreForTest,
  __setPeerCronsClientForTest,
  openChatAutomationJob,
  usePeerCrons,
} from "./peerCrons";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeCron(id: string, name: string, status?: "Running" | "Success"): CronJob {
  return {
    id,
    name,
    description: null,
    workspace_id: "ws-sauron",
    team_id: "team-mvp",
    schedule: "*/5 * * * *",
    enabled: true,
    agent: "claude",
    model: null,
    reasoning_effort: null,
    task: "watch chat",
    cwd: "/work/sauron",
    role: null,
    creator_tab_id: "c15b0aa7",
    report_target_tab_id: "c15b0aa7",
    oneshot: false,
    max_history: 10,
    created_at: 1000,
    last_run: status ? { run_id: "r1", started_at: 2000, finished_at: status === "Running" ? null : 2500, status, tab_id: "tab-run" } : null,
    next_run: Date.now() + 60_000,
    jitter_max_ms: null,
    protected: false,
  };
}

afterEach(() => {
  __resetPeerCronsStoreForTest();
  cronSelectionStore.close();
  vi.restoreAllMocks();
});

describe("peerCrons", () => {
  it("refreshes peer crons event-driven on cron-run-finished without polling", async () => {
    const railListeners = new Map<string, Set<(event: PeerEvent) => void>>();
    vi.spyOn(peerEventRail, "observe").mockImplementation((peerId, listener) => {
      const set = railListeners.get(peerId) ?? new Set();
      set.add(listener);
      railListeners.set(peerId, set);
      return () => { set.delete(listener); };
    });
    const intervals = vi.spyOn(globalThis, "setInterval");

    let phase = 0;
    const calls: string[] = [];
    __setPeerCronsClientForTest(() => ({
      json: async (_method: string, path: string) => {
        calls.push(path);
        if (path === "/api/crons") {
          return phase === 0
            ? [makeCron("cron-1", "sauron-chat-watch", "Success")]
            : [makeCron("cron-1", "sauron-chat-watch", "Running")];
        }
        return { contract_version: 1, machine_id: "eight", machine_name: "eight", resources: [], provenance: { freshness: "fresh", offline: false } };
      },
    }) as unknown as TransportClient);

    const state: { current: ReturnType<typeof usePeerCrons> | null } = { current: null };
    function Probe() {
      state.current = usePeerCrons("eight", true);
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.current?.crons).toHaveLength(1);
      expect(state.current?.crons[0].last_run?.status).toBe("Success");
      expect(intervals).not.toHaveBeenCalled();

      phase = 1;
      await act(async () => {
        for (const listener of railListeners.get("eight") ?? []) listener({ type: "cron-run-finished" });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.current?.crons[0].last_run?.status).toBe("Running");
      expect(calls.filter((path) => path === "/api/crons")).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("treats 403 from a restricted peer as restricted with empty crons and no failure state", async () => {
    vi.spyOn(peerEventRail, "observe").mockImplementation(() => () => {});
    __setPeerCronsClientForTest(() => ({
      json: async () => {
        throw new TransportError(403, "Forbidden", '{"error":"Peer not authorized"}');
      },
    }) as unknown as TransportClient);

    const state: { current: ReturnType<typeof usePeerCrons> | null } = { current: null };
    function Probe() {
      state.current = usePeerCrons("restricted-peer", true);
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.current?.restricted).toBe(true);
      expect(state.current?.failed).toBe(false);
      expect(state.current?.crons).toEqual([]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("opens the peer cron in cronSelectionStore from a chat completion card Open job action", async () => {
    const watch = makeCron("cron-watch-id", "sauron-chat-watch", "Success");
    __setPeerCronsClientForTest(() => ({
      json: async (_method: string, path: string) => {
        if (path === "/api/crons") return [watch];
        return { contract_version: 1, machine_id: "eight", machine_name: "eight", resources: [], provenance: { freshness: "fresh", offline: false } };
      },
    }) as unknown as TransportClient);

    await openChatAutomationJob({
      origin: { kind: "automation", source: "cron", name: "sauron-chat-watch" },
      peerId: "eight",
      peerName: "eight",
      workspaceId: "ws-sauron",
      teamId: "team-mvp",
      rawTabId: "c15b0aa7",
    });

    expect(cronSelectionStore.get()).toEqual({
      cronId: "cron-watch-id",
      workspaceId: "ws-sauron",
      peerId: "eight",
      peerName: "eight",
    });
  });
});
