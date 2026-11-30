import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab, Workspace } from "../../lib/types";
import {
  createLiveTranscriptApi,
  type LiveTranscriptApi,
  type TranscriptOverview,
  type TranscriptReadiness,
} from "../../lib/transport/liveTranscript";
import {
  __resetWorkspaceAppsStoreForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
  type AppScope,
  useAllApps,
  workspaceAppsSelectionStore,
} from "../../lib/workspaceApps";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { WorkspaceAppAttachmentRow } from "../Apps/WorkspaceAppAttachmentRow";
import { WorkspaceAppHostLayer } from "../Apps/WorkspaceAppHostLayer";
import {
  __setNativeAppWindowsAdapterForTest,
  type NativeAppWindowsAdapter,
} from "../Apps/workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import { ComposerActionButton } from "./ComposerActionButton";
import {
  DOMIOS_APP_PROTOCOL,
} from "../Apps/workspaceAppBridgeModel";
import {
  LIVE_TRANSCRIPT_HANDLE,
  LIVE_TRANSCRIPT_SLUG,
  type LiveTranscriptSnapshot,
} from "./liveTranscriptBridge";
import { LiveTranscriptHost } from "./LiveTranscriptHost";
import { clearRememberedLiveTranscriptRect } from "./liveTranscriptWindowModel";
import { useLiveTranscriptHost } from "./useLiveTranscriptPanel";
import type { ComposerVoiceHandle } from "./voice/useComposerVoice";
import type { LiveDictation } from "./voice/useLiveDictation";
import type { useLiveTranscriptCapture } from "./voice/useLiveTranscriptCapture";

const bridgeMocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => ({})),
  listen: vi.fn<
    (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>
  >(async () => () => {}),
}));

vi.mock("../../lib/bridge", () => ({
  invoke: bridgeMocks.invoke,
  listen: bridgeMocks.listen,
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

const captureControls = vi.hoisted(() => ({
  byTab: new Map<string, { start: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; phase: string }>(),
}));

vi.mock("./voice/useLiveTranscriptCapture", () => ({
  useLiveTranscriptCapture: ({ tabId }: { tabId: string }) => {
    const [phase, setPhase] = useState<ReturnType<typeof useLiveTranscriptCapture>["phase"]>("idle");
    const [provisional, setProvisional] = useState("");
    const start = vi.fn(async () => {
      setPhase("recording");
      setProvisional("Live spoken words");
    });
    const pause = vi.fn(async () => {
      setPhase("paused");
      setProvisional("");
    });
    captureControls.byTab.set(tabId, { start, pause, phase });
    return {
      phase,
      revision: phase === "recording" ? 1 : 0,
      provisional,
      error: null,
      start,
      pause,
    };
  },
}));

function makeTab(id: string, title: string, props: Partial<Tab> = {}): Tab {
  return {
    id,
    title,
    tab_type: "Terminal",
    pty_id: null,
    cwd: null,
    workspace_id: "ws-1",
    ...props,
  };
}

function makeWorkspace(tabIds: string[]): Workspace {
  return {
    id: "ws-1",
    name: "Work",
    tabs: tabIds,
    active_tab_id: tabIds[0] ?? null,
  } as unknown as Workspace;
}

function makeVoiceUi(): ComposerVoiceHandle {
  return {
    voice: { recording: false, elapsedMs: 0, error: null, start: vi.fn(), stop: vi.fn() },
    buttonRef: { current: null },
    voiceMode: null,
    voiceBusy: false,
    bubblePose: { x: 0, y: 0, sx: 1, sy: 1 },
    isHold: false,
    isLocked: false,
    voiceActive: false,
    mainIsSend: false,
    mainTitle: "Dictation",
    voicePressed: false,
    cancelArmed: false,
    startVoice: vi.fn(),
    moveVoice: vi.fn(),
    stopToPreview: vi.fn(),
    lockFromPointerCancel: vi.fn(),
  } as unknown as ComposerVoiceHandle;
}

function makeDictation(): LiveDictation {
  return {
    phase: "idle",
    setup: null,
    error: null,
    active: () => false,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    finishThen: vi.fn(),
    dismissSetup: vi.fn(),
  } as unknown as LiveDictation;
}

function makeTranscriptApi(tabId: string) {
  const readiness: TranscriptReadiness = {
    asr: { state: "ready" },
    concierge: "ready",
    configured: true,
    defaultTrigger: "direct_batch",
    router: {
      provider: "local",
      model: "small",
      providers: [{ id: "local", displayName: "Local", defaultModel: "small", models: ["small"] }],
    },
  };
  const status: TranscriptOverview["status"] = {
    committedSeq: 2,
    trigger: "direct_batch",
    concierge: "ready",
    configured: true,
    binding: { ownerTabId: tabId, revision: 1, target: { kind: "attached", epochId: "ep-1" } },
    router: { provider: "local", model: "small", activity: "idle" },
  };
  const api: LiveTranscriptApi = {
    subscribeChanges: vi.fn(() => () => {}),
    readiness: vi.fn(async () => readiness),
    overview: vi.fn(async () => ({ status, cursor: { ackedSeq: 1, seenSeq: 1 } })),
    history: vi.fn(async () => ({
      rows: [
        { seq: 1, atMs: 1000, content: { kind: "speech" as const, text: "First sentence." } },
        { seq: 2, atMs: 2000, content: { kind: "speech" as const, text: "Second sentence." } },
      ],
      gaps: [],
      nextFromSeq: null,
    })),
    events: vi.fn(async () => ({ actions: [], nextAfterSeq: null })),
    epoch: vi.fn(async () => ({
      rows: [{ id: "t-1", type: "thinking", content: "Evaluating spoken request" } as never],
      nextOffset: null,
    })),
    attach: vi.fn(async () => {}),
    save: vi.fn(async () => ({ id: "mem-1" })),
    route: vi.fn(async () => ({ accepted: true })),
    trigger: vi.fn(async () => ({ triggered: true, forwarded: true })),
    subscribeTrigger: vi.fn(() => () => {}),
    feedback: vi.fn(async () => ({
      ok: true,
      forward: {
        forwardId: "f-1",
        range: { fromSeq: 1, toSeq: 1 },
        sourceRange: { fromSeq: 1, toSeq: 1 },
        sentText: "First sentence.",
        sentExcerpt: "First sentence.",
        targetTabId: tabId,
        targetTitle: "Shell",
        atMs: 1000,
      },
    })),
  };
  return api;
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  captureControls.byTab.clear();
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
  __setNativeAppWindowsAdapterForTest(null);
  workspaceAppWindowStore.reset();
  workspaceAppsSelectionStore.close();
  clearRememberedLiveTranscriptRect();
  __resetWorkspaceAppsStoreForTest();
});

async function mountWorkspaceHarness() {
  const activeApps: ActiveAppInstance[] = [];
  const postedMessages: Array<{ appId: string; payload: unknown; handle?: string }> = [];
  const launchedCalls: Array<{ slug: string; scope: AppScope; workspaceId?: string }> = [];
  const apis = new Map<string, LiveTranscriptApi>();
  const detachedOpen = vi.fn(async () => ({ app_id: "app_lt_1", x: 100, y: 100, width: 420, height: 440 }));
  const detachedFocus = vi.fn(async () => true);
  const detachedClose = vi.fn(async () => true);

  const nativeAdapter: NativeAppWindowsAdapter = {
    supported: true,
    openWindow: detachedOpen,
    focusWindow: detachedFocus,
    closeWindow: detachedClose,
    listWindows: vi.fn(async () => []),
    emitRedock: vi.fn(async () => {}),
    listenBounds: vi.fn(async () => () => {}),
    listenClosed: vi.fn(async () => () => {}),
    listenRedock: vi.fn(async () => () => {}),
    listenDrag: vi.fn(async () => () => {}),
  };
  __setNativeAppWindowsAdapterForTest(nativeAdapter);

  vi.mocked(createLiveTranscriptApi).mockImplementation((tabId: string) => {
    let api = apis.get(tabId);
    if (!api) {
      api = makeTranscriptApi(tabId);
      apis.set(tabId, api);
    }
    return api;
  });

  let seq = 1;
  __setWorkspaceAppsClientForTest({
    list: vi.fn(async () => ({ active: [...activeApps], saved: [] })),
    launch: vi.fn(async (slug, scope, workspaceId) => {
      launchedCalls.push({ slug, scope, workspaceId });
      const existing = activeApps.find(
        (a) =>
          a.slug === slug &&
          a.scope?.kind === "tab" &&
          scope.kind === "tab" &&
          a.scope.tab_id === scope.tab_id,
      );
      if (existing) return existing;
      const tabId = scope.kind === "tab" ? scope.tab_id : "";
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
        serve_url: `http://127.0.0.1:49999/apps/app_lt_${seq - 1}/index.html`,
        controller_tab_id: tabId,
        controller_tab_title: tabId === "tab-a" ? "Shell" : "Agent",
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
    close: vi.fn(async (appId) => {
      const idx = activeApps.findIndex((a) => a.app_id === appId);
      if (idx >= 0) activeApps.splice(idx, 1);
    }),
  });

  const tabA = makeTab("tab-a", "Shell");
  const tabB = makeTab("tab-b", "Agent", { agent_type: "claude" });
  const ws = makeWorkspace([tabA.id, tabB.id]);
  const muxState = {
    tabs: { [tabA.id]: tabA, [tabB.id]: tabB },
    workspaces: [ws],
    active_workspace_id: ws.id,
    activeTabIds: { [ws.id]: tabA.id },
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => muxState);
  const voiceUi = makeVoiceUi();
  const dictation = makeDictation();

  function Harness() {
    const transcript = useLiveTranscriptHost();
    const { active } = useAllApps(true);
    const [activeTabId, setActiveTabId] = useState(tabA.id);
    const anchorRect = { left: 300, top: 680, right: 1180, bottom: 760, width: 880, height: 80 };
    return (
      <div>
        <button type="button" data-testid="switch-tab-b" onClick={() => setActiveTabId(tabB.id)}>
          Switch to B
        </button>
        <button
          type="button"
          data-testid="open-idle"
          onClick={() => transcript?.open(activeTabId, { autostart: false, anchorRect })}
        >
          Open Idle
        </button>
        <div data-testid="sidebar-attachments">
          {active.map((app) => (
            <WorkspaceAppAttachmentRow
              key={app.app_id}
              app={app}
              workspaceId={ws.id}
              isActive={false}
              insetPx={12}
              sortable={false}
              onOpen={(w, id) => workspaceAppsSelectionStore.openApp(w, id)}
              onClose={() => {}}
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
        >
          <ComposerActionButton
            voiceUi={voiceUi}
            dictation={dictation}
            sendDisabled={false}
            onSend={() => {}}
            onOpenLiveTranscript={() =>
              transcript?.open(activeTabId, { autostart: true, anchorRect })
            }
          />
        </WorkspaceAppHostLayer>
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
    activeApps,
    postedMessages,
    launchedCalls,
    apis,
    detachedOpen,
    detachedFocus,
  };
}

function swipeUpMicButton(pointerType: "mouse" | "touch") {
  const button = document.querySelector<HTMLButtonElement>('[data-testid="composer-voice-button"]');
  expect(button).not.toBeNull();
  button!.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      pointerId: 7,
      pointerType,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 500,
    }),
  );
  button!.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId: 7,
      pointerType,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 420,
    }),
  );
  button!.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId: 7,
      pointerType,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 420,
    }),
  );
}

describe("Live Transcript built-in Workspace App", () => {
  it("opens as a tab-bound floating Workspace App on swipe-up (touch and mouse), shows attached row, and removes legacy portal panel", async () => {
    const h = await mountWorkspaceHarness();

    await act(async () => {
      swipeUpMicButton("touch");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.launchedCalls).toHaveLength(1);
    expect(h.launchedCalls[0]).toMatchObject({
      slug: LIVE_TRANSCRIPT_SLUG,
      scope: { kind: "tab", tab_id: "tab-a" },
    });
    expect(h.activeApps).toHaveLength(1);

    const appId = h.activeApps[0].app_id;
    const surface = document.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${appId}"]`);
    expect(surface).not.toBeNull();
    expect(surface?.dataset.windowMode).toBe("floating");
    expect(surface?.dataset.liveTranscript).toBe("true");

    const attachmentRow = document.querySelector<HTMLElement>('[data-testid="workspace-app-attachment-row"]');
    expect(attachmentRow).not.toBeNull();
    expect(attachmentRow?.dataset.appId).toBe(appId);
    const liveDot = attachmentRow?.querySelector<HTMLElement>('[data-testid="live-transcript-row-dot"]');
    expect(liveDot).not.toBeNull();
    expect(liveDot?.dataset.live).toBe("true");

    // Legacy portal panel and collapsed orb are completely deleted.
    expect(document.querySelector(".ct-live-panel")).toBeNull();
    expect(document.querySelector(".ct-live-orb")).toBeNull();

    // Global iframe allow attribute NEVER includes microphone.
    const iframe = surface?.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("allow")).toBe("autoplay; fullscreen; pointer-lock");
    expect(iframe?.getAttribute("allow")).not.toContain("microphone");

    // Re-swiping up with mouse on the same tab reuses the single tab instance.
    await act(async () => {
      swipeUpMicButton("mouse");
    });
    expect(h.activeApps).toHaveLength(1);
  });

  it("maintains strictly one instance per tab across multiple tabs", async () => {
    const h = await mountWorkspaceHarness();

    await act(async () => {
      swipeUpMicButton("mouse");
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="switch-tab-b"]')?.click();
    });
    await act(async () => {
      swipeUpMicButton("touch");
    });

    expect(h.activeApps).toHaveLength(2);
    expect(h.activeApps.map((a) => a.controller_tab_id)).toEqual(["tab-a", "tab-b"]);
    expect(document.querySelectorAll('[data-testid="workspace-app-attachment-row"]')).toHaveLength(2);
  });

  it("preserves host capture & transcript across floating -> docked -> detached modes and intercepts bridge actions without agent chat", async () => {
    const h = await mountWorkspaceHarness();

    await act(async () => {
      swipeUpMicButton("mouse");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const appId = h.activeApps[0].app_id;
    const api = h.apis.get("tab-a")!;
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("recording");

    const latestSnapshot = () =>
      [...h.postedMessages]
        .reverse()
        .find((m) => m.appId === appId && (m.payload as LiveTranscriptSnapshot)?.kind === "snapshot")
        ?.payload as LiveTranscriptSnapshot | undefined;

    expect(latestSnapshot()?.capturePhase).toBe("recording");
    expect(latestSnapshot()?.rows).toHaveLength(2);

    // Transition floating -> docked right -> detached OS window: capture stays alive!
    await act(async () => {
      workspaceAppWindowStore.dockRight(appId, "ws-1");
    });
    expect(workspaceAppWindowStore.get().entries[appId]?.mode).toBe("docked");
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("recording");

    const surface = document.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${appId}"]`);
    const iframe = surface?.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    const fakeFrameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe!, "contentWindow", { value: fakeFrameWindow, configurable: true });

    // Simulate iframe domios:ready -> pushes fresh snapshot; trigger/pause/load_thoughts -> intercepted by host (never chat_send_text).
    const beforeCount = h.postedMessages.length;
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: { protocol: DOMIOS_APP_PROTOCOL, type: "domios:ready" },
        }),
      );
    });
    expect(h.postedMessages.length).toBeGreaterThan(beforeCount);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            protocol: DOMIOS_APP_PROTOCOL,
            type: "domios:action",
            action: "live_transcript:trigger",
            payload: {},
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            protocol: DOMIOS_APP_PROTOCOL,
            type: "domios:action",
            action: "live_transcript:load_thoughts",
            payload: { epoch: "ep-1", offset: 0 },
          },
        }),
      );
    });

    expect(api.trigger).toHaveBeenCalledOnce();
    expect(api.epoch).toHaveBeenCalledOnce();
    expect(bridgeMocks.invoke).not.toHaveBeenCalledWith("chat_send_text", expect.anything());

    // Detach to OS window: main-window capture stays live!
    await act(async () => {
      workspaceAppWindowStore.detachToOsWindow(appId, "ws-1");
    });
    expect(workspaceAppWindowStore.isDetached(appId)).toBe(true);
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("recording");

    // Pause via intercepted action pauses capture cleanly and leaves static muted row dot.
    await act(async () => {
      const pausePayload = {
        protocol: DOMIOS_APP_PROTOCOL,
        type: "domios:action",
        action: "live_transcript:pause",
        payload: {},
      };
      // Detached window routes via dispatchLiveTranscriptAction; test direct host action dispatch too.
      const { dispatchLiveTranscriptAction } = await import("./liveTranscriptBridge");
      dispatchLiveTranscriptAction(appId, pausePayload.action, pausePayload.payload);
    });
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("paused");
    const pausedDot = document.querySelector<HTMLElement>('[data-testid="live-transcript-row-dot"]');
    expect(pausedDot).not.toBeNull();
    expect(pausedDot?.dataset.live).toBe("false");
  });

  it("hides the sidebar row dot when Live Transcript is off", async () => {
    await mountWorkspaceHarness();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-idle"]')?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const attachmentRow = document.querySelector<HTMLElement>('[data-testid="workspace-app-attachment-row"]');
    expect(attachmentRow).not.toBeNull();
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("idle");
    expect(attachmentRow?.querySelector('[data-testid="live-transcript-row-dot"]')).toBeNull();
  });
});
