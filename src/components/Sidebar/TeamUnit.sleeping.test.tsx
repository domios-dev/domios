import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import type { Notification, Tab } from "../../lib/types";
import { useWakeOnOpen } from "../Terminal/useWakeOnOpen";
import { TeamUnit } from "./TeamUnit";
import { groupAttention, tabAttention } from "./tabAttention";
import { partitionSleepingWorkers } from "./workspaceTeamModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeWorkerTab(id: string, overrides: Partial<Tab> = {}): Tab {
  return {
    id,
    pty_id: overrides.frozen ? null : `pty-${id}`,
    tab_type: "Terminal",
    title: id,
    cwd: "/repo",
    backing: { kind: "pty" },
    role: "Worker",
    team_id: "team-sleep",
    agent_type: "fixture",
    agent_session_id: `sess-${id}`,
    session_binding_nonce: `nonce-${id}`,
    reported_session_binding_nonce: `nonce-${id}`,
    boot_stage: overrides.frozen ? "pty_starting" : "agent_ready",
    frozen: false,
    ...overrides,
  };
}

describe("TeamUnit Sleeping (N) workers subsection", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("partitions awake and sleeping workers by tab.frozen", () => {
    const awake = makeWorkerTab("w-awake", { frozen: false });
    const sleeping = makeWorkerTab("w-sleep", { frozen: true, slept_at_ms: 1000 });
    const { awakeWorkers, sleepingWorkers } = partitionSleepingWorkers([
      { tab: awake, index: 0 },
      { tab: sleeping, index: 1 },
    ]);
    expect(awakeWorkers.map((member) => member.tab.id)).toEqual(["w-awake"]);
    expect(sleepingWorkers.map((member) => member.tab.id)).toEqual(["w-sleep"]);
  });

  it("hides Sleeping subsection when there are no sleeping workers", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <TeamUnit
            team={{ id: "team-awake", name: "Awake", lifecycle: "active", created_at: 0, workspace_id: "ws" }}
            plan={null}
            tabs={{}}
            managers={null}
            managerCount={0}
            workers={<button data-testid="awake-worker">Worker A</button>}
            workerCount={1}
            sleepingWorkerCount={0}
            workingWorkerCount={0}
            providers={[]}
            onOpenEffort={() => {}}
          />,
        );
      });
      expect(host.querySelector('[data-testid="awake-worker"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="sleeping-workers-section"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("renders sleeping workers collapsed by default, surfaces urgent attention on header, and expands on click", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const asleepFail = makeWorkerTab("w-fail", { frozen: true, slept_at_ms: 1000 });
    const asleepFocus = makeWorkerTab("w-focus", { frozen: true, slept_at_ms: 1000, focus_requested: true });
    const notifications: Notification[] = [
      {
        id: "notif-1",
        tab_id: asleepFail.id,
        title: "Merge failed",
        body: "conflict",
        level: "failure",
        read: false,
        timestamp: 100,
      } as Notification,
    ];
    const attentionByTab = {
      [asleepFail.id]: tabAttention(asleepFail, "Idle", notifications),
      [asleepFocus.id]: tabAttention(asleepFocus, "Idle", notifications),
    };
    const sleepingAttention = groupAttention([asleepFail.id, asleepFocus.id], attentionByTab);
    expect(sleepingAttention).toEqual({ count: 2, level: "failure" });

    try {
      await act(async () => {
        root.render(
          <TeamUnit
            team={{ id: "team-sleep", name: "Alpha", lifecycle: "active", created_at: 0, workspace_id: "ws" }}
            plan={null}
            tabs={{ [asleepFail.id]: asleepFail, [asleepFocus.id]: asleepFocus }}
            managers={null}
            managerCount={0}
            workers={<button data-testid="awake-worker">Active Worker</button>}
            workerCount={3}
            sleepingWorkers={
              <>
                <button data-testid="sleeping-worker-fail">Fail Worker</button>
                <button data-testid="sleeping-worker-focus">Focus Worker</button>
              </>
            }
            sleepingWorkerCount={2}
            workingWorkerCount={0}
            attention={{ sleepingWorkers: sleepingAttention }}
            providers={[]}
            onOpenEffort={() => {}}
          />,
        );
      });

      const toggle = host.querySelector('[data-testid="sleeping-workers-collapse-toggle"]') as HTMLButtonElement | null;
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute("aria-expanded")).toBe("false");
      expect(toggle?.textContent).toContain("Sleeping (2)");
      expect(toggle?.getAttribute("aria-label")).toContain("2 needs attention");
      const mark = host.querySelector('[data-testid="sleeping-workers-attention-mark"]');
      expect(mark?.getAttribute("data-kind")).toBe("failure");
      expect(host.querySelector('[data-testid="sleeping-workers-list"]')).toBeNull();
      expect(host.querySelector('[data-testid="awake-worker"]')).not.toBeNull();

      await act(async () => {
        toggle?.click();
      });

      expect(toggle?.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector('[data-testid="sleeping-workers-attention-mark"]')).toBeNull();
      expect(host.querySelector('[data-testid="sleeping-worker-fail"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="sleeping-worker-focus"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("surfaces focus_requested and action_needed marks on the collapsed Sleeping header", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const requestedTab = makeWorkerTab("w-req", { frozen: true, slept_at_ms: 1000, focus_requested: true });
    const attention = groupAttention([requestedTab.id], {
      [requestedTab.id]: tabAttention(requestedTab, "Idle", []),
    });
    expect(attention).toEqual({ count: 1, level: "requested" });

    try {
      await act(async () => {
        root.render(
          <TeamUnit
            team={{ id: "team-req", name: "Beta", lifecycle: "active", created_at: 0, workspace_id: "ws" }}
            plan={null}
            tabs={{ [requestedTab.id]: requestedTab }}
            managers={null}
            managerCount={0}
            workers={null}
            workerCount={1}
            sleepingWorkers={<button data-testid="sleeping-worker-req">Req Worker</button>}
            sleepingWorkerCount={1}
            workingWorkerCount={0}
            attention={{ sleepingWorkers: attention }}
            providers={[]}
            onOpenEffort={() => {}}
          />,
        );
      });

      const mark = host.querySelector('[data-testid="sleeping-workers-attention-mark"]');
      expect(mark?.getAttribute("data-kind")).toBe("requested");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe("useWakeOnOpen explicit sleep visibility guard", () => {
  it("does not immediately wake a tab put to sleep while visible, then wakes it when reopened", async () => {
    const wakes: string[] = [];
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "wake_tab") wakes.push(String(args?.tabId ?? ""));
      return { accepted: true } as T;
    });

    function Harness({ tab, visible }: { tab: Tab; visible: boolean }) {
      useWakeOnOpen(tab, visible);
      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const awakeTab = makeWorkerTab("w-visible", { frozen: false });
    const sleptTab = makeWorkerTab("w-visible", { frozen: true, slept_at_ms: 5000 });

    try {
      await act(async () => {
        root.render(<Harness tab={awakeTab} visible={true} />);
      });
      expect(wakes).toEqual([]);

      await act(async () => {
        root.render(<Harness tab={sleptTab} visible={true} />);
      });
      expect(wakes).toEqual([]);

      await act(async () => {
        root.render(<Harness tab={sleptTab} visible={false} />);
      });
      await act(async () => {
        root.render(<Harness tab={sleptTab} visible={true} />);
      });
      expect(wakes).toEqual(["w-visible"]);
    } finally {
      __setInvokeForTest(null);
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
