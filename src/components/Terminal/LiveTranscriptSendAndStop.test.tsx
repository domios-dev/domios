import { readFileSync } from "node:fs";
import path from "node:path";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishNotice } from "../../lib/notices";
import { TransportError } from "../../lib/transportClient";
import type { Tab, Workspace } from "../../lib/types";
import {
  createLiveTranscriptApi,
  type LiveTranscriptApi,
  type TranscriptForward,
  type TranscriptOverview,
  type TranscriptReadiness,
  type TranscriptRoutingSample,
  type TranscriptRow,
  type TriggerOutcome,
} from "../../lib/transport/liveTranscript";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
  useAllApps,
  workspaceAppsSelectionStore,
} from "../../lib/workspaceApps";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { WorkspaceAppAttachmentRow } from "../Apps/WorkspaceAppAttachmentRow";
import { WorkspaceAppHostLayer } from "../Apps/WorkspaceAppHostLayer";
import { stopWorkspaceAppById } from "../Apps/sidebarAppMenu";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import {
  dispatchLiveTranscriptAction,
  LIVE_TRANSCRIPT_HANDLE,
  LIVE_TRANSCRIPT_SLUG,
  type LiveTranscriptSnapshot,
  type LiveTranscriptThoughtsPayload,
} from "./liveTranscriptBridge";
import { LiveTranscriptHost } from "./LiveTranscriptHost";
import { clearRememberedLiveTranscriptRect } from "./liveTranscriptWindowModel";
import { useLiveTranscriptHost } from "./useLiveTranscriptPanel";
import type { useLiveTranscriptCapture } from "./voice/useLiveTranscriptCapture";

vi.mock("../../lib/notices", () => ({
  publishNotice: vi.fn(),
}));

vi.mock("../../lib/bridge", () => ({
  invoke: vi.fn(async () => ({})),
  listen: vi.fn(async () => () => {}),
}));

vi.mock("../../lib/webApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/webApi")>()),
  webRequestContext: () => 1,
  relayTarget: () => null,
}));

vi.mock("../../lib/transport/liveTranscript", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/transport/liveTranscript")>()),
  directTranscriptAvailable: () => true,
  createLiveTranscriptApi: vi.fn(),
}));

const captureMockState = vi.hoisted(() => ({
  pauseCalls: [] as Array<{ tabId: string; reason: string }>,
  startCalls: [] as Array<{ tabId: string }>,
  phaseByTab: new Map<string, string>(),
}));

vi.mock("./voice/useLiveTranscriptCapture", () => ({
  useLiveTranscriptCapture: ({ tabId }: { tabId: string }) => {
    const [phase, setPhase] = useState<ReturnType<typeof useLiveTranscriptCapture>["phase"]>("idle");
    useEffect(() => {
      captureMockState.phaseByTab.set(tabId, phase);
    }, [tabId, phase]);
    useEffect(() => {
      return () => {
        captureMockState.pauseCalls.push({ tabId, reason: "unmount" });
        captureMockState.phaseByTab.set(tabId, "paused");
      };
    }, [tabId]);
    const start = vi.fn(async () => {
      captureMockState.startCalls.push({ tabId });
      setPhase("recording");
    });
    const pause = vi.fn(async (reason = "manual") => {
      captureMockState.pauseCalls.push({ tabId, reason });
      setPhase("paused");
    });
    return {
      phase,
      revision: phase === "recording" ? 1 : 0,
      provisional: "",
      error: null,
      start,
      pause,
    };
  },
}));

const APP_JS_SOURCE = readFileSync(
  path.resolve(
    process.cwd(),
    "src-tauri/crates/codeterm-service-core/src/service/workspace_apps/builtin_apps/live_transcript/app.js",
  ),
  "utf8",
);

function mountRealAppJs(onAction: (action: string, payload: unknown) => void) {
  const container = document.createElement("div");
  container.id = "app";
  document.body.append(container);
  const handleCbs: Array<(payload: unknown) => void> = [];
  const origDomios = (window as unknown as { domios?: unknown }).domios;
  (window as unknown as { domios: unknown }).domios = {
    onHandle: (name: string, cb: (payload: unknown) => void) => {
      if (name === LIVE_TRANSCRIPT_HANDLE) handleCbs.push(cb);
    },
    onMessage: () => {},
    ready: () => {},
    action: (action: string, payload: unknown) => onAction(action, payload),
  };
  new Function(APP_JS_SOURCE)();
  return {
    container,
    deliver: (payload: LiveTranscriptSnapshot | LiveTranscriptThoughtsPayload) => {
      for (const cb of handleCbs) cb(payload);
    },
    cleanup: () => {
      if (origDomios === undefined) delete (window as unknown as { domios?: unknown }).domios;
      else (window as unknown as { domios: unknown }).domios = origDomios;
      container.remove();
    },
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  captureMockState.pauseCalls.length = 0;
  captureMockState.startCalls.length = 0;
  captureMockState.phaseByTab.clear();
  workspaceAppWindowStore.reset();
  workspaceAppsSelectionStore.close();
  clearRememberedLiveTranscriptRect();
  __resetWorkspaceAppsStoreForTest();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  __setWorkspaceAppsClientForTest(null);
  workspaceAppWindowStore.reset();
  workspaceAppsSelectionStore.close();
  clearRememberedLiveTranscriptRect();
  __resetWorkspaceAppsStoreForTest();
});

async function mountSendAndStopHarness(options?: {
  committedSeq?: number;
  ackedSeq?: number;
  lastRouteError?: string | null;
  triggerImpl?: () => Promise<TriggerOutcome>;
  closeImpl?: (appId: string) => Promise<void>;
  samples?: TranscriptRoutingSample[];
  forwards?: TranscriptForward[];
}) {
  let committedSeq = options?.committedSeq ?? 2;
  let ackedSeq = options?.ackedSeq ?? 0;
  let lastRouteError: string | null = options?.lastRouteError ?? null;
  let forwards: TranscriptForward[] = options?.forwards ?? [];
  let samples: TranscriptRoutingSample[] = options?.samples ?? [];
  const activeApps: ActiveAppInstance[] = [];
  const postedMessages: Array<{ appId: string; payload: unknown; handle?: string }> = [];
  let seq = 1;

  const readiness: TranscriptReadiness = {
    asr: { state: "ready" },
    concierge: "ready",
    configured: true,
    defaultTrigger: "manual",
    router: {
      provider: "local",
      model: "qwen2.5-3b-instruct-q4_k_m",
      providers: [
        {
          id: "local",
          displayName: "Local",
          defaultModel: "qwen2.5-3b-instruct-q4_k_m",
          models: ["qwen2.5-3b-instruct-q4_k_m"],
        },
      ],
    },
  };

  const api: LiveTranscriptApi = {
    subscribeChanges: vi.fn(() => () => {}),
    subscribeTrigger: vi.fn(() => () => {}),
    readiness: vi.fn(async () => readiness),
    overview: vi.fn(async (): Promise<TranscriptOverview> => ({
      status: {
        committedSeq,
        trigger: "manual",
        concierge: "ready",
        configured: true,
        binding: { ownerTabId: "tab-a", revision: 1, target: { kind: "local" } },
        router: { provider: "local", model: "qwen2.5-3b-instruct-q4_k_m", activity: "idle" },
        lastRouteError,
      },
      cursor: { ackedSeq, seenSeq: ackedSeq },
      forwards,
    })),
    history: vi.fn(async () => ({
      rows:
        committedSeq > 0
          ? ([
              {
                seq: 1,
                atMs: 1_796_064_500_000,
                content: { kind: "speech", text: "Check the build status please." },
              },
              ...(committedSeq >= 2
                ? [
                    {
                      seq: 2,
                      atMs: 1_796_064_501_000,
                      content: { kind: "speech" as const, text: "Report any errors." },
                    },
                  ]
                : []),
            ] as TranscriptRow[])
          : [],
      gaps: [],
      nextFromSeq: null,
    })),
    events: vi.fn(async () => ({ actions: [], nextAfterSeq: null })),
    epoch: vi.fn(async () => ({ rows: [], nextOffset: null })),
    trainingLog: vi.fn(async () => ({
      totalSamples: samples.length,
      sendCount: samples.filter((s) => s.decision.action === "send").length,
      ignoreCount: samples.filter((s) => s.decision.action === "ignore").length,
      waitCount: 0,
      recentSamples: samples,
    })),
    attach: vi.fn(async () => {}),
    route: vi.fn(async () => ({ accepted: true })),
    trigger: vi.fn(async () => {
      if (options?.triggerImpl) return options.triggerImpl();
      ackedSeq = committedSeq;
      forwards = [
        {
          forwardId: "fwd-local-1",
          epochId: null,
          range: { fromSeq: 1, toSeq: committedSeq },
          sourceRange: { fromSeq: 1, toSeq: committedSeq },
          atMs: 1_796_064_502_000,
          targetTabId: "tab-a",
          targetTitle: "Dante",
          sentText: "Check the build status please. Report any errors.",
          sentExcerpt: "Check the build status please. Report any errors.",
          rationale: "Rows 1..2: direct build status request.",
        },
      ];
      samples = [
        {
          sampleId: "smp-1",
          ts: 1_796_064_502_000,
          source: "local_concierge",
          provider: "local",
          model: "qwen2.5-3b-instruct-q4_k_m",
          range: { fromSeq: 1, toSeq: committedSeq },
          unreadRows: [
            { seq: 1, dtMs: -1000, text: "Check the build status please." },
            { seq: 2, dtMs: 0, text: "Report any errors." },
          ],
          decision: {
            action: "send",
            rationale: "Rows 1..2: direct build status request.",
            targetTabId: "tab-a",
            message: "Check the build status please. Report any errors.",
            sourceRange: { fromSeq: 1, toSeq: committedSeq },
          },
          forwardId: "fwd-local-1",
          latencyMs: 910,
        },
      ];
      return { triggered: true, forwarded: true, targetTabId: "tab-a", targetTitle: "Dante" };
    }),
    feedback: vi.fn(async () => ({
      ok: true,
      forward: forwards[0],
    })),
    save: vi.fn(async () => ({ id: "mem-1" })),
  };

  vi.mocked(createLiveTranscriptApi).mockReturnValue(api);

  const closeClient = vi.fn(async (appId: string) => {
    if (options?.closeImpl) {
      await options.closeImpl(appId);
    }
    const idx = activeApps.findIndex((a) => a.app_id === appId);
    if (idx >= 0) activeApps.splice(idx, 1);
  });

  __setWorkspaceAppsClientForTest({
    list: vi.fn(async () => ({ active: [...activeApps], saved: [] })),
    launch: vi.fn(async (slug, scope, workspaceId) => {
      const existing = activeApps.find((a) => a.slug === slug);
      const tabId = scope.kind === "tab" ? scope.tab_id : "";
      if (existing) {
        existing.scope = scope;
        existing.controller_tab_id = tabId;
        return { ...existing };
      }
      const inst: ActiveAppInstance = {
        app_id: `app_lt_${seq++}`,
        slug,
        workspace_id: workspaceId ?? "ws-1",
        title: "Live Transcript",
        description: "Live speech transcript bound to its owner tab",
        icon: "audio-lines",
        open_handles: [LIVE_TRANSCRIPT_HANDLE],
        saved: true,
        source: { kind: "builtin", id: LIVE_TRANSCRIPT_SLUG },
        serve_url: `http://127.0.0.1:49999/apps/app_lt_${seq - 1}/index.html`, frame_url: `http://127.0.0.1:49999/apps/app_lt_${seq - 1}/index.html`,
        controller_tab_id: tabId,
        controller_tab_title: "Dante",
        scope,
        revision: 1,
        created_at: Date.now(),
      };
      activeApps.push(inst);
      return inst;
    }),
    post: vi.fn(async (appId, payload, handle) => {
      postedMessages.push({ appId, payload, handle });
    }),
    close: closeClient,
  });

  const tabA: Tab = {
    id: "tab-a",
    title: "Dante",
    tab_type: "Terminal",
    pty_id: null,
    cwd: null,
    workspace_id: "ws-1",
    agent_type: "claude",
  };
  const ws = {
    id: "ws-1",
    name: "Work",
    tabs: [tabA.id],
    active_tab_id: tabA.id,
  } as unknown as Workspace;
  const muxState = {
    tabs: { [tabA.id]: tabA },
    workspaces: [ws],
    active_workspace_id: ws.id,
    activeTabIds: { [ws.id]: tabA.id },
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => muxState);

  function Harness() {
    const transcript = useLiveTranscriptHost();
    const { active } = useAllApps(true);
    return (
      <div>
        <button
          type="button"
          data-testid="open-lt"
          onClick={() => transcript?.open(tabA.id, { autostart: false })}
        >
          Open
        </button>
        <button
          type="button"
          data-testid="open-lt-autostart"
          onClick={() => transcript?.open(tabA.id, { autostart: true })}
        >
          Open Autostart
        </button>
        <div data-testid="sidebar">
          {active.map((app) => (
            <WorkspaceAppAttachmentRow
              key={app.app_id}
              app={app}
              workspaceId={ws.id}
              isActive={false}
              insetPx={12}
              sortable={false}
              onOpen={(w, id) => workspaceAppsSelectionStore.openApp(w, id)}
              onClose={(id) => {
                void stopWorkspaceAppById(id, app.title);
              }}
            />
          ))}
        </div>
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[ws]}
          activeWorkspaceId={ws.id}
          tabs={muxState.tabs}
          onActivateWorkspace={() => {}}
          onClearOverlays={() => {}}
        />
      </div>
    );
  }

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <MuxStateStoreContext.Provider value={store}>
        <LiveTranscriptHost>
          <Harness />
        </LiveTranscriptHost>
      </MuxStateStoreContext.Provider>,
    );
  });

  return {
    api,
    activeApps,
    postedMessages,
    closeClient,
    setCommittedSeq: (next: number) => {
      committedSeq = next;
    },
    setLastRouteError: (next: string | null) => {
      lastRouteError = next;
    },
    setSamples: (next: TranscriptRoutingSample[]) => {
      samples = next;
    },
  };
}

describe("Live Transcript Send outcomes, Concierge diagnostics, and Stop app", () => {
  it("never skips Send silently when blocked and pushes visible outcomes plus Qwen decisions to app.js", async () => {
    const h = await mountSendAndStopHarness({ committedSeq: 0, ackedSeq: 0 });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-lt"]')?.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const appId = h.activeApps[0].app_id;
    const latestSnapshot = () =>
      [...h.postedMessages]
        .reverse()
        .find((m) => m.appId === appId && (m.payload as LiveTranscriptSnapshot)?.kind === "snapshot")
        ?.payload as LiveTranscriptSnapshot;

    const latestThoughts = () =>
      [...h.postedMessages]
        .reverse()
        .find((m) => m.appId === appId && (m.payload as LiveTranscriptThoughtsPayload)?.kind === "thoughts")
        ?.payload as LiveTranscriptThoughtsPayload | undefined;

    const appDom = mountRealAppJs((action, payload) => {
      dispatchLiveTranscriptAction(appId, action, payload);
    });

    try {
      // 1. No unread speech and idle -> clicking Send must NOT silently skip; shows one human reason.
      appDom.deliver(latestSnapshot());
      const sendBtn = appDom.container.querySelector<HTMLButtonElement>(".lt-send");
      expect(sendBtn).not.toBeNull();
      expect(sendBtn?.getAttribute("aria-disabled")).toBe("true");

      await act(async () => {
        sendBtn?.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      appDom.deliver(latestSnapshot());
      expect(h.api.trigger).not.toHaveBeenCalled();
      expect(appDom.container.querySelector(".lt-status")?.textContent).toContain("Nothing new to send.");

      // 2. Unread speech arrives -> Send calls POST /trigger, advances cursor, pushes "Sent." to status line.
      h.setCommittedSeq(2);
      await act(async () => {
        dispatchLiveTranscriptAction(appId, "live_transcript:refresh", {});
        await new Promise((r) => setTimeout(r, 0));
      });
      appDom.deliver(latestSnapshot());
      const readySendBtn = appDom.container.querySelector<HTMLButtonElement>(".lt-send")!;
      expect(readySendBtn.getAttribute("aria-disabled")).toBeNull();

      await act(async () => {
        readySendBtn.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      appDom.deliver(latestSnapshot());
      expect(h.api.trigger).toHaveBeenCalledTimes(1);
      expect(appDom.container.querySelector(".lt-status")?.textContent).toContain("Sent to Dante.");

      // 3. Local Concierge Thoughts button renders and shows what was sent to Qwen and what it decided.
      const thoughtsBtn = appDom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open current Concierge thoughts"]',
      );
      expect(thoughtsBtn).not.toBeNull();
      await act(async () => {
        thoughtsBtn?.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(h.api.trainingLog).toHaveBeenCalledTimes(1);
      const thoughtsPayload = latestThoughts();
      expect(thoughtsPayload?.epoch).toBe("local");
      expect(thoughtsPayload?.items).toHaveLength(1);
      appDom.deliver(thoughtsPayload!);
      const inspector = appDom.container.querySelector(".lt-thoughts");
      expect(inspector?.textContent).toContain("Sent to router:");
      expect(inspector?.textContent).toContain("Check the build status please.");
      expect(inspector?.textContent).toContain("Decision: send → Dante");
      expect(inspector?.textContent).not.toContain("Provider-published reasoning is unavailable");
    } finally {
      appDom.cleanup();
    }
  });

  it("surfaces human copy without raw API paths, quiet Details disclosure, Retry, and Thoughts failure row", async () => {
    const rawError =
      "Local Concierge request failed (error sending request); managed runtime wake failed: managed runtime startup timed out while the local model was still loading";
    let attempts = 0;
    const h = await mountSendAndStopHarness({
      committedSeq: 1,
      ackedSeq: 0,
      triggerImpl: async () => {
        attempts += 1;
        h.setLastRouteError(rawError);
        h.setSamples([
          {
            sampleId: "smp-err-1",
            ts: 1_796_064_505_000,
            source: "local_concierge",
            provider: "local",
            model: "qwen2.5-3b-instruct-q4_k_m",
            range: { fromSeq: 1, toSeq: 1 },
            unreadRows: [{ seq: 1, dtMs: 0, text: "Check the build status please." }],
            decision: {
              action: "error",
              rationale: rawError,
              targetTabId: null,
              message: null,
              sourceRange: null,
            },
            error: rawError,
            latencyMs: 22056,
          },
        ]);
        throw new TransportError(409, "/api/live-transcript/tab-a/trigger", rawError);
      },
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-lt"]')?.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const appId = h.activeApps[0].app_id;
    const latestSnapshot = () =>
      [...h.postedMessages]
        .reverse()
        .find((m) => m.appId === appId && (m.payload as LiveTranscriptSnapshot)?.kind === "snapshot")
        ?.payload as LiveTranscriptSnapshot;
    const latestThoughts = () =>
      [...h.postedMessages]
        .reverse()
        .find((m) => m.appId === appId && (m.payload as LiveTranscriptThoughtsPayload)?.kind === "thoughts")
        ?.payload as LiveTranscriptThoughtsPayload | undefined;

    const appDom = mountRealAppJs((action, payload) => {
      dispatchLiveTranscriptAction(appId, action, payload);
    });

    try {
      await act(async () => {
        dispatchLiveTranscriptAction(appId, "live_transcript:trigger", {});
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      const snap = latestSnapshot();
      expect(snap.feedback).toBe("Couldn't reach the local Concierge model.");
      expect(snap.feedback).not.toContain("/api/live-transcript/");
      expect(snap.routeError).toBe("Couldn't reach the local Concierge model.");
      expect(snap.routeErrorDetail).toBe(rawError);

      appDom.deliver(snap);
      const statusText = appDom.container.querySelector(".lt-status")?.textContent ?? "";
      expect(statusText).toContain("Couldn't reach the local Concierge model.");
      expect(statusText).not.toContain("/api/live-transcript/");

      const receipt = appDom.container.querySelector(".lt-receipt-item");
      expect(receipt?.textContent).toContain("Not delivered");
      expect(receipt?.textContent).toContain("Couldn't reach the local Concierge model.");
      expect(receipt?.textContent).not.toContain(rawError);

      // Quiet Details disclosure reveals raw error on demand.
      const detailsBtn = Array.from(appDom.container.querySelectorAll<HTMLButtonElement>("button.lt-disclosure"))
        .find((btn) => btn.textContent?.includes("Details"));
      expect(detailsBtn).not.toBeUndefined();
      expect(detailsBtn?.getAttribute("aria-expanded")).toBe("false");
      detailsBtn?.click();
      expect(appDom.container.querySelector(".lt-receipt-details")?.textContent).toContain(rawError);

      // Retry stays active and triggers a fresh attempt.
      const retryBtn = Array.from(appDom.container.querySelectorAll<HTMLButtonElement>("button"))
        .find((btn) => btn.textContent === "Retry");
      expect(retryBtn).not.toBeUndefined();
      expect(retryBtn?.disabled).toBe(false);
      await act(async () => {
        retryBtn?.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(attempts).toBe(2);

      // Opening Thoughts shows what was sent to Qwen and why it failed.
      const thoughtsBtn = appDom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open current Concierge thoughts"]',
      );
      await act(async () => {
        thoughtsBtn?.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      appDom.deliver(latestThoughts()!);
      const inspector = appDom.container.querySelector(".lt-thoughts");
      expect(inspector?.textContent).toContain("FAILED");
      expect(inspector?.textContent).toContain("Sent to router:");
      expect(inspector?.textContent).toContain("Check the build status please.");
      expect(inspector?.textContent).toContain("Failed: Couldn't reach the local Concierge model.");
      expect(inspector?.textContent).toContain("Details: Local Concierge request failed");
    } finally {
      appDom.cleanup();
    }
  });

  it("Stop app closes Live Transcript, releases capture, removes sidebar row, and reopening starts fresh", async () => {
    const h = await mountSendAndStopHarness();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-lt-autostart"]')?.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const firstId = h.activeApps[0].app_id;
    expect(captureMockState.phaseByTab.get("tab-a")).toBe("recording");
    expect(document.querySelector(`[data-testid="workspace-app-surface-${firstId}"]`)).not.toBeNull();
    expect(document.querySelector('[data-testid="workspace-app-attachment-row"]')).not.toBeNull();

    // Open the floating window's 3-dot More menu and click Stop app.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')?.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-stop-item"]')?.click();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(h.closeClient).toHaveBeenCalledWith(firstId);
    expect(h.activeApps).toHaveLength(0);
    expect(document.querySelector(`[data-testid="workspace-app-surface-${firstId}"]`)).toBeNull();
    expect(document.querySelector('[data-testid="workspace-app-attachment-row"]')).toBeNull();
    expect(captureMockState.pauseCalls.some((c) => c.tabId === "tab-a")).toBe(true);

    // Reopening starts a fresh instance.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-lt"]')?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.activeApps).toHaveLength(1);
    expect(h.activeApps[0].app_id).not.toBe(firstId);
  });

  it("fails visibly with one human sentence when Stop app runs while reconnecting", async () => {
    const h = await mountSendAndStopHarness({
      closeImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-lt"]')?.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const appId = h.activeApps[0].app_id;

    // 1. Window menu Stop app shows dedicated unclipped alert bar below header.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')?.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-stop-item"]')?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    const alertBar = document.querySelector<HTMLElement>('[data-testid="workspace-app-action-error"]');
    expect(alertBar).not.toBeNull();
    expect(alertBar?.textContent).toContain("Could not stop Live Transcript while reconnecting to Domios.");
    expect(h.activeApps).toHaveLength(1);

    // 2. Sidebar Stop app publishes a visible Error toast instead of swallowing the error.
    await act(async () => {
      await stopWorkspaceAppById(appId, "Live Transcript");
    });
    expect(publishNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "toast",
        severity: "Error",
        title: "Could not stop Live Transcript while reconnecting to Domios.",
      }),
    );
  });
});
