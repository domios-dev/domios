import { readFileSync } from "node:fs";
import path from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab, Workspace } from "../../lib/types";
import { createDictationTransport } from "../../lib/transport/dictation";
import {
  createLiveTranscriptApi,
  type LiveTranscriptApi,
  type TranscriptOverview,
  type TranscriptReadiness,
  type TranscriptRow,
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
import { DraftStorageFixture } from "../../test/draftStorage.testdata";
import { WorkspaceAppAttachmentRow } from "../Apps/WorkspaceAppAttachmentRow";
import { WorkspaceAppHostLayer } from "../Apps/WorkspaceAppHostLayer";
import {
  __setNativeAppWindowsAdapterForTest,
  type NativeAppWindowsAdapter,
} from "../Apps/workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";
import { ChatComposer } from "./ChatComposer";
import { ComposerActionButton } from "./ComposerActionButton";
import {
  DOMIOS_APP_PROTOCOL,
} from "../Apps/workspaceAppBridgeModel";
import {
  dispatchLiveTranscriptAction,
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
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async (cmd) => {
    if (cmd === "list_agent_providers" || cmd === "delayed_send_list") return [];
    return {};
  }),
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

vi.mock("../../lib/transport/dictation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/transport/dictation")>()),
  remoteDictationUnavailable: () => null,
  createDictationTransport: vi.fn(),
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
    trainingLog: vi.fn(async () => ({
      totalSamples: 1,
      sendCount: 1,
      ignoreCount: 0,
      waitCount: 0,
      recentSamples: [
        {
          sampleId: "sample-1",
          ts: 2000,
          source: "local_concierge",
          provider: "local",
          model: "small",
          range: { fromSeq: 1, toSeq: 2 },
          unreadRows: [{ seq: 2, dtMs: 0, text: "Second sentence." }],
          decision: {
            action: "send",
            rationale: "Rows 2..2: direct command.",
            targetTabId: tabId,
            message: "Second sentence.",
            sourceRange: { fromSeq: 2, toSeq: 2 },
          },
          forwardId: "f-1",
          latencyMs: 320,
        },
      ],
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
      const tabId = scope.kind === "tab" ? scope.tab_id : "";
      const existing =
        slug === LIVE_TRANSCRIPT_SLUG
          ? activeApps.find((a) => a.slug === slug)
          : activeApps.find(
              (a) =>
                a.slug === slug &&
                a.scope?.kind === "tab" &&
                scope.kind === "tab" &&
                a.scope.tab_id === scope.tab_id,
            );
      if (existing) {
        existing.scope = scope;
        existing.workspace_id = workspaceId ?? existing.workspace_id;
        existing.controller_tab_id = tabId || null;
        existing.controller_tab_title = tabId === "tab-a" ? "Shell" : "Agent";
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

  it("enforces a single global Live Transcript instance, moves it to another tab preserving floating mode/rect, and hands over capture cleanly", async () => {
    const h = await mountWorkspaceHarness();

    await act(async () => {
      swipeUpMicButton("mouse");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.activeApps).toHaveLength(1);
    const originalId = h.activeApps[0].app_id;
    expect(h.activeApps[0].controller_tab_id).toBe("tab-a");
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("recording");

    const customRect = { x: 180, y: 120, width: 440, height: 390 };
    await act(async () => {
      workspaceAppWindowStore.updateFloatingRect(originalId, customRect);
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="switch-tab-b"]')?.click();
    });
    await act(async () => {
      swipeUpMicButton("touch");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // Strictly one global instance, same app_id moved to tab-b, floating mode & rect preserved.
    expect(h.activeApps).toHaveLength(1);
    expect(h.activeApps[0].app_id).toBe(originalId);
    expect(h.activeApps[0].controller_tab_id).toBe("tab-b");
    expect(h.activeApps[0].scope).toEqual({ kind: "tab", tab_id: "tab-b" });
    expect(document.querySelectorAll('[data-testid="workspace-app-attachment-row"]')).toHaveLength(1);
    const entry = workspaceAppWindowStore.get().entries[originalId];
    expect(entry?.mode).toBe("floating");
    expect(entry?.floating.x).toBe(customRect.x);
    expect(entry?.floating.y).toBe(customRect.y);
    expect(entry?.floating.width).toBe(customRect.width);
    expect(entry?.floating.height).toBe(customRect.height);
    expect(captureControls.byTab.get("tab-b")?.phase).toBe("recording");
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
      workspaceAppWindowStore.dockApp(appId, "ws-1", "right");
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
          origin: "http://127.0.0.1:49999",
          data: { protocol: DOMIOS_APP_PROTOCOL, type: "domios:ready" },
        }),
      );
    });
    expect(h.postedMessages.length).toBeGreaterThan(beforeCount);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          origin: "http://127.0.0.1:49999",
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
          origin: "http://127.0.0.1:49999",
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

  it("opens Live Transcript via swipe-up through real ChatComposer & ComposerActionButton into the window store even when pointer capture drops and dictation start is in flight", async () => {
    const originalAudioContext = globalThis.AudioContext;
    class StubAudioContext {
      audioWorklet = { addModule: async () => {} };
      destination = {};
      close = async () => {};
      resume = async () => {};
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} });
    }
    vi.stubGlobal("AudioContext", StubAudioContext);

    try {
      for (const pointerType of ["mouse", "touch"] as const) {
        workspaceAppWindowStore.reset();
        workspaceAppsSelectionStore.close();
        clearRememberedLiveTranscriptRect();
        __resetWorkspaceAppsStoreForTest();

        let startAborted = false;
        const cancelMock = vi.fn(async () => {});
        vi.mocked(createDictationTransport).mockImplementation(() => ({
          start: (signal?: AbortSignal) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => {
                startAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              });
            }),
          frame: vi.fn(),
          finish: vi.fn(),
          cancel: cancelMock,
        }) as unknown as ReturnType<typeof createDictationTransport>);

        const activeApps: ActiveAppInstance[] = [];
        __setWorkspaceAppsClientForTest({
          list: vi.fn(async () => ({ active: [...activeApps], saved: [] })),
          launch: vi.fn(async (slug, scope, workspaceId) => {
            const tabId = scope.kind === "tab" ? scope.tab_id : "";
            const inst: ActiveAppInstance = {
              app_id: `app_lt_composer_${pointerType}`,
              slug,
              workspace_id: workspaceId ?? "ws-1",
              title: "Live Transcript",
              description: "Live speech transcript bound to its owner tab",
              icon: "audio-lines",
              open_handles: [LIVE_TRANSCRIPT_HANDLE],
              saved: true,
              source: { kind: "builtin", id: LIVE_TRANSCRIPT_SLUG },
              serve_url: `http://127.0.0.1:49999/apps/app_lt_composer_${pointerType}/index.html`, frame_url: `http://127.0.0.1:49999/apps/app_lt_composer_${pointerType}/index.html`,
              controller_tab_id: tabId,
              controller_tab_title: "Shell",
              scope,
              revision: 1,
              created_at: Date.now(),
            };
            activeApps.push(inst);
            return inst;
          }),
          post: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        });
        vi.mocked(createLiveTranscriptApi).mockImplementation((tabId) => makeTranscriptApi(tabId));

        const tabA = makeTab("tab-a", "Shell");
        const ws = makeWorkspace([tabA.id]);
        const muxState = {
          tabs: { [tabA.id]: tabA },
          workspaces: [ws],
          teams: [],
          active_workspace_id: ws.id,
          focused_tab_id: tabA.id,
          notifications: [],
          tabStatuses: {},
          toasts: [],
          activeTabIds: { [ws.id]: tabA.id },
          generation: 1,
          pendingCloses: [],
        } as unknown as ExtendedState;
        const store = createMuxStateStore(() => muxState);

        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);

        await act(async () => {
          root?.render(
            <DraftStorageFixture>
              <MuxStateStoreContext.Provider value={store}>
                <LiveTranscriptHost>
                  <WorkspaceAppHostLayer
                    mainView="workspace"
                    navigationReady
                    workspaces={[ws]}
                    activeWorkspaceId={ws.id}
                    tabs={muxState.tabs}
                    onActivateWorkspace={() => {}}
                    onClearOverlays={() => {}}
                  >
                    <ChatComposer
                      tabId={tabA.id}
                      tabProvider={null}
                      pendingPrompt={null}
                      attachments={[]}
                      addAttachments={() => {}}
                      removeAttachment={() => {}}
                      clearAttachments={() => {}}
                      handlePasteEvent={() => {}}
                      onWillSendMessage={() => {}}
                      addOptimistic={() => "opt-1"}
                      updateOptimistic={() => {}}
                      observeChatSendStatus={() => {}}
                      showComposerError={() => {}}
                    />
                  </WorkspaceAppHostLayer>
                </LiveTranscriptHost>
              </MuxStateStoreContext.Provider>
            </DraftStorageFixture>,
          );
        });

        const button = document.querySelector<HTMLButtonElement>('[data-testid="composer-voice-button"]');
        expect(button).not.toBeNull();

        await act(async () => {
          button!.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              cancelable: true,
              pointerId: 11,
              pointerType,
              isPrimary: true,
              button: 0,
              clientX: 300,
              clientY: 500,
            }),
          );
          button!.dispatchEvent(
            new PointerEvent("lostpointercapture", {
              bubbles: true,
              pointerId: 11,
              pointerType,
              isPrimary: true,
              clientX: 300,
              clientY: 485,
            }),
          );
          document.body.dispatchEvent(
            new PointerEvent("pointermove", {
              bubbles: true,
              pointerId: 11,
              pointerType,
              isPrimary: true,
              clientX: 300,
              clientY: 410,
            }),
          );
          document.body.dispatchEvent(
            new PointerEvent("pointerup", {
              bubbles: true,
              pointerId: 11,
              pointerType,
              isPrimary: true,
              clientX: 300,
              clientY: 410,
            }),
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });

        expect(startAborted).toBe(true);
        expect(cancelMock).toHaveBeenCalledOnce();
        expect(activeApps).toHaveLength(1);
        const appId = activeApps[0].app_id;
        expect(workspaceAppWindowStore.get().entries[appId]?.mode).toBe("floating");
        const surface = document.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${appId}"]`);
        expect(surface?.dataset.windowMode).toBe("floating");
        expect(surface?.dataset.liveTranscript).toBe("true");

        await act(async () => {
          root?.unmount();
        });
        root = null;
        host.remove();
        host = null;
      }
    } finally {
      if (originalAudioContext) vi.stubGlobal("AudioContext", originalAudioContext);
      else vi.unstubAllGlobals();
    }
  });

  it("maps bridge actions to exact API bodies with no unknown fields and auto-starts after Start Live Mode attach", async () => {
    const h = await mountWorkspaceHarness();
    let attached = false;
    const api = makeTranscriptApi("tab-a");
    vi.mocked(api.overview).mockImplementation(async () => ({
      status: {
        committedSeq: 0,
        trigger: "manual",
        concierge: attached ? "ready" : "needs_attachment",
        configured: true,
        binding: {
          ownerTabId: "tab-a",
          revision: attached ? 1 : 0,
          target: attached ? { kind: "local" } : { kind: "detached" },
        },
        router: { provider: "local", model: "qwen2.5-3b-instruct-q4_k_m", activity: "idle" },
      },
      cursor: { ackedSeq: 0, seenSeq: 0 },
    }));
    vi.mocked(api.attach).mockImplementation(async () => {
      attached = true;
    });
    vi.mocked(createLiveTranscriptApi).mockReturnValue(api);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-idle"]')?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const appId = h.activeApps[0].app_id;
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("idle");

    // Start Live Mode sends { trigger, autostart: true } — host must strip autostart and any rogue keys.
    await act(async () => {
      dispatchLiveTranscriptAction(appId, "live_transcript:attach", {
        trigger: "manual",
        autostart: true,
        unexpectedKey: "must-not-reach-api",
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(api.attach).toHaveBeenCalledTimes(1);
    const firstBody = vi.mocked(api.attach).mock.calls[0][0];
    expect(firstBody).toEqual({ trigger: "manual" });
    expect(Object.keys(firstBody)).toEqual(["trigger"]);
    expect(captureControls.byTab.get("tab-a")?.phase).toBe("recording");

    // modeOnly and route also map strictly to exact API shapes.
    await act(async () => {
      dispatchLiveTranscriptAction(appId, "live_transcript:attach", {
        modeOnly: true,
        trigger: "manual",
        defaultMicTap: true,
        externalTab: "dropped",
        autostart: true,
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(vi.mocked(api.attach).mock.calls[1][0]).toEqual({
      modeOnly: true,
      trigger: "manual",
      defaultMicTap: true,
    });

    await act(async () => {
      dispatchLiveTranscriptAction(appId, "live_transcript:route", {
        range: { fromSeq: 1, toSeq: 2, rogue: true },
        extra: "dropped",
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.route).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.route).mock.calls[0][0]).toEqual({ fromSeq: 1, toSeq: 2 });
    expect(Object.keys(vi.mocked(api.route).mock.calls[0][0])).toEqual(["fromSeq", "toSeq"]);

    // Invalid feedback verdict is dropped; valid feedback forwards exact args.
    await act(async () => {
      dispatchLiveTranscriptAction(appId, "live_transcript:feedback", {
        forwardId: "f-1",
        verdict: "invalid",
      });
      dispatchLiveTranscriptAction(appId, "live_transcript:feedback", {
        forwardId: "f-1",
        verdict: "wrong_send",
        extra: "dropped",
      });
    });
    expect(api.feedback).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.feedback).mock.calls[0].slice(0, 2)).toEqual(["f-1", "wrong_send"]);
  });

  it("pushes newly committed passages to the app, renders them in app.js, and ignores stale snapshots", async () => {
    let notifyChanged: (() => void) | null = null;
    let committedRows: TranscriptRow[] = [];

    const api = makeTranscriptApi("tab-a");
    vi.mocked(api.subscribeChanges).mockImplementation((cb) => {
      notifyChanged = cb;
      return () => {
        notifyChanged = null;
      };
    });
    vi.mocked(api.overview).mockImplementation(async () => ({
      status: {
        committedSeq: committedRows.length,
        trigger: "manual",
        concierge: "ready",
        configured: true,
        binding: { ownerTabId: "tab-a", revision: 1, target: { kind: "local" } },
        router: { provider: "local", model: "qwen2.5-3b-instruct-q4_k_m", activity: "idle" },
      },
      cursor: { ackedSeq: 0, seenSeq: 0 },
    }));
    vi.mocked(api.history).mockImplementation(async () => ({
      rows: committedRows,
      gaps: [],
      nextFromSeq: null,
    }));

    const h = await mountWorkspaceHarness();
    vi.mocked(createLiveTranscriptApi).mockReturnValue(api);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="open-idle"]')?.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const appId = h.activeApps[0].app_id;
    const snapshots = () =>
      h.postedMessages
        .filter((m) => m.appId === appId && (m.payload as LiveTranscriptSnapshot)?.kind === "snapshot")
        .map((m) => m.payload as LiveTranscriptSnapshot);

    const initialList = snapshots();
    const initialSnap = initialList[initialList.length - 1]!;
    expect(initialSnap.rows).toHaveLength(0);
    expect(initialSnap.items).toHaveLength(0);
    expect(typeof initialSnap.snapshotVersion).toBe("number");

    // Simulate committed speech arriving from live capture on the server.
    committedRows = [
      {
        seq: 1,
        atMs: 1_796_064_500_000,
        content: { kind: "speech", text: "A small blue lantern sits beside the kitchen window." },
      },
    ];
    await act(async () => {
      notifyChanged?.();
      await new Promise((r) => setTimeout(r, 0));
    });

    const committedList = snapshots();
    const committedSnap = committedList[committedList.length - 1]!;
    expect(committedSnap.rows).toHaveLength(1);
    expect(committedSnap.items).toHaveLength(1);
    expect((committedSnap.snapshotVersion ?? 0) > (initialSnap.snapshotVersion ?? 0)).toBe(true);

    // Execute the real builtin live_transcript/app.js against the pushed snapshots.
    const appContainer = document.createElement("div");
    appContainer.id = "app";
    document.body.append(appContainer);
    const handleCbs: Array<(payload: unknown) => void> = [];
    const origDomios = (window as unknown as { domios?: unknown }).domios;
    (window as unknown as { domios: unknown }).domios = {
      onHandle: (name: string, cb: (payload: unknown) => void) => {
        if (name === LIVE_TRANSCRIPT_HANDLE) handleCbs.push(cb);
      },
      onMessage: () => {},
      ready: () => {},
      action: () => {},
    };
    try {
      const appJsPath = path.resolve(
        process.cwd(),
        "src-tauri/crates/codeterm-service-core/src/service/workspace_apps/builtin_apps/live_transcript/app.js",
      );
      const appSource = readFileSync(appJsPath, "utf8");
      new Function(appSource)();
      expect(handleCbs).toHaveLength(1);

      // Deliver committed snapshot -> passage renders with spoken text.
      handleCbs[0](committedSnap);
      expect(appContainer.querySelectorAll("article.lt-passage")).toHaveLength(1);
      expect(appContainer.textContent).toContain("A small blue lantern sits beside the kitchen window.");

      // Out-of-order older snapshot must NOT wipe the rendered committed passage.
      handleCbs[0](initialSnap);
      expect(appContainer.querySelectorAll("article.lt-passage")).toHaveLength(1);
      expect(appContainer.textContent).toContain("A small blue lantern sits beside the kitchen window.");
    } finally {
      if (origDomios === undefined) delete (window as unknown as { domios?: unknown }).domios;
      else (window as unknown as { domios: unknown }).domios = origDomios;
      appContainer.remove();
    }
  });
});
