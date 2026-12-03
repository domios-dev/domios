import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { peerEventRail, type PeerEvent } from "../../lib/peerEventRail";
import type { CronJob } from "../../lib/types";
import type { Service } from "../MeshPanel/types";
import { CronWorkspaceView } from "./CronWorkspaceView";

const peerRequests = vi.hoisted(() => ({
  calls: [] as Array<{ peerId?: string; method: string; path: string }>,
  job: null as CronJob | null,
  resources: [] as Service[],
  failInventory: false,
}));

vi.mock("../../lib/daemonBootstrap", async (actual) => ({
  ...(await actual<typeof import("../../lib/daemonBootstrap")>()),
  daemonTransportForPeer: (peerId?: string) => ({
    json: async (method: string, path: string) => {
      peerRequests.calls.push({ peerId, method, path });
      if (path.startsWith("/api/crons/") && path.endsWith("/history")) return [];
      if (path.startsWith("/api/crons/")) return peerRequests.job;
      if (path === "/api/mesh/inventory") {
        if (peerRequests.failInventory) throw new Error("inventory unavailable");
        return {
          contract_version: 1,
          machine_id: peerId ?? "eight",
          machine_name: "eight",
          resources: peerRequests.resources,
          provenance: { freshness: "fresh", offline: false },
        };
      }
      return {};
    },
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeJob(status: "Running" | "Success" = "Success"): CronJob {
  return {
    id: "cron-watch",
    name: "sauron-chat-watch",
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
    last_run: { run_id: "r1", started_at: 2000, finished_at: status === "Running" ? null : 2500, status, tab_id: "tab-run" },
    next_run: Date.now() + 300_000,
    jitter_max_ms: null,
    protected: false,
  };
}

function makeService(fullAccess: boolean): Service {
  const mutate = fullAccess ? { allowed: true } : { allowed: false, unavailable_reason: "not_authorized" as const };
  return {
    id: "cron_cron-watch",
    resource_id: "cron_cron-watch",
    name: "sauron-chat-watch",
    kind: "cron",
    protected: false,
    health_mode: "http",
    health_interval: 0,
    health_ttl: 0,
    health: { status: "healthy" },
    push_enabled: false,
    schedule: "*/5 * * * *",
    last_run_status: "Success",
    next_run: Date.now() + 300_000,
    registered_at: 1000,
    updated_at: 1000,
    enabled: true,
    machine_id: "eight",
    machine_name: "eight",
    capabilities: {
      get: { allowed: true },
      history: { allowed: true },
      trigger: mutate,
      enable: mutate,
      disable: mutate,
      cancel: mutate,
      update_schedule: mutate,
      delete: mutate,
    },
  };
}

afterEach(() => {
  peerRequests.calls = [];
  peerRequests.job = null;
  peerRequests.resources = [];
  peerRequests.failInventory = false;
  vi.restoreAllMocks();
});

describe("CronWorkspaceView remote peer", () => {
  it("loads a remote peer cron read-only when the peer grants ReadOnly and refreshes via peerEventRail", async () => {
    const listeners = new Set<(event: PeerEvent) => void>();
    vi.spyOn(peerEventRail, "observe").mockImplementation((_peerId, listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });

    peerRequests.job = makeJob("Success");
    peerRequests.resources = [makeService(false)];

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<CronWorkspaceView cronId="sauron-chat-watch" peerId="eight" peerName="eight" />);
        await Promise.resolve();
        await Promise.resolve();
      });
      for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });

      expect(host.textContent).toContain("sauron-chat-watch");
      expect(host.textContent).toContain("eight");
      const triggerBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Trigger now"));
      expect(triggerBtn?.disabled).toBe(true);

      // Event-driven refresh updates to running state without polling.
      peerRequests.job = makeJob("Running");
      peerRequests.resources = [{ ...makeService(false), last_run_status: "Running" }];
      await act(async () => {
        for (const listener of listeners) listener({ type: "cron-run-finished" });
        await Promise.resolve();
        await Promise.resolve();
      });
      for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });

      expect(peerRequests.calls.filter((c) => c.peerId === "eight" && c.path === "/api/crons/sauron-chat-watch").length).toBeGreaterThanOrEqual(2);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("enables mutating controls for a Full-access peer and falls back to read-only if inventory fails", async () => {
    vi.spyOn(peerEventRail, "observe").mockImplementation(() => () => {});
    peerRequests.job = makeJob("Success");
    peerRequests.resources = [makeService(true)];

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<CronWorkspaceView cronId="cron-watch" peerId="eight" peerName="eight" />);
        await Promise.resolve();
        await Promise.resolve();
      });
      for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });

      const triggerFull = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Trigger now"));
      expect(triggerFull?.disabled).toBe(false);

      peerRequests.failInventory = true;
      peerRequests.resources = [];
      await act(async () => {
        root.render(<CronWorkspaceView cronId="cron-watch" peerId="eight-fallback" peerName="eight" />);
        await Promise.resolve();
        await Promise.resolve();
      });
      for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });

      const triggerFallback = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Trigger now"));
      expect(triggerFallback?.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
