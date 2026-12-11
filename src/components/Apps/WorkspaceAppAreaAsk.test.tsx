import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
  type AskWorkspaceAppRequest,
} from "../../lib/workspaceApps";
import { resetCaptureOwnershipForTest } from "../Terminal/voice/localRecordingCaptureModel";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import { APP_AREA_ASK_CHIP_HINT } from "./WorkspaceAppAreaAskLayer";
import { APP_ASK_NO_SCREENSHOT_NOTE } from "./workspaceAppAskModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-video",
    slug: "video-studio",
    workspace_id: "ws-1",
    title: "Video Studio",
    saved: true,
    source: { kind: "dir", path: "/apps/video-studio" },
    serve_url: "http://127.0.0.1:45123/apps/app-video/index.html", frame_url: "http://127.0.0.1:45123/apps/app-video/index.html",
    controller_tab_id: "tab-studio",
    controller_tab_title: "Studio",
    revision: 1,
    state: { view: "timeline", playhead: "00:12" },
    created_at: 1000,
    ...overrides,
  };
}

function setBox(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }),
  });
}

async function flushAsync() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function dragSelection(
  overlay: HTMLElement,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  setBox(overlay, { left: 0, top: 0, width: 800, height: 500 });
  await act(async () => {
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: start.x, clientY: start.y }),
    );
  });
  await act(async () => {
    overlay.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 1, clientX: end.x, clientY: end.y }),
    );
  });
  await act(async () => {
    overlay.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: end.x, clientY: end.y }),
    );
  });
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("WorkspaceAppView area Ask", () => {
  let host: HTMLDivElement;
  let root: Root;
  const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
  const askCalls: Array<{ appId: string; req: AskWorkspaceAppRequest }> = [];
  const originalRaf = globalThis.requestAnimationFrame;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    invokeCalls.length = 0;
    askCalls.length = 0;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;

    __setWorkspaceAppsClientForTest({
      ask: async (appId, req) => {
        askCalls.push({ appId, req });
        return {
          ok: true,
          app_id: appId,
          target_tab_id: req.target_tab_id ?? "tab-studio",
          delivery: "written",
          delivery_id: "send-host-1",
        };
      },
    });
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args?: Record<string, unknown>) => {
      invokeCalls.push({ cmd, args });
      if (cmd === "save_clipboard_image") return "/tmp/domios/images/app-snip.png";
      return null;
    }) as <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    globalThis.requestAnimationFrame = originalRaf;
    __setWorkspaceAppsClientForTest(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    resetCaptureOwnershipForTest();
  });

  it("shows Ask with label in full/detached and icon-only in docked/floating, and omits it on LiveTranscript", async () => {
    const tabs: WorkspaceAppAgentTab[] = [{ id: "tab-studio", title: "Studio" }];
    for (const mode of ["full", "docked", "floating", "detached"] as const) {
      await act(async () => {
        root.render(<WorkspaceAppView app={makeApp()} agentTabs={tabs} mode={mode} />);
      });
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]');
      expect(btn, `Ask button must render in mode=${mode}`).not.toBeNull();
      expect(btn?.getAttribute("aria-label")).toBe("Ask about an area (Ctrl+Shift+A)");
      expect(btn?.getAttribute("title")).toBe("Ask about an area (Ctrl+Shift+A)");
      expect(btn?.textContent?.trim()).toBe(mode === "full" || mode === "detached" ? "Ask" : "");
    }

    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={makeApp({ source: { kind: "builtin", id: "live-transcript" }, title: "Live Transcript" })}
          agentTabs={tabs}
          mode="floating"
        />,
      );
    });
    expect(host.querySelector('[data-testid="workspace-app-ask-btn"]')).toBeNull();
  });

  it("places the Drag to select an area · Cancel chip inside the app frame and cancels via Cancel or Esc in every mode", async () => {
    const tabs: WorkspaceAppAgentTab[] = [{ id: "tab-studio", title: "Studio" }];
    for (const mode of ["full", "docked", "floating", "detached"] as const) {
      await act(async () => {
        root.render(<WorkspaceAppView app={makeApp()} agentTabs={tabs} mode={mode} />);
      });
      const askBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]')!;
      await act(async () => {
        askBtn.click();
      });
      const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
      const frameWrap = host.querySelector<HTMLElement>(".workspace-app-iframe-wrap")!;
      const chip = host.querySelector<HTMLElement>('[data-testid="surface-snip-hint"]')!;
      expect(chip, `chip in mode=${mode}`).not.toBeNull();
      expect(frameWrap.contains(chip)).toBe(true);
      expect(header.contains(chip)).toBe(false);
      expect(chip.textContent).toContain(APP_AREA_ASK_CHIP_HINT);
      expect(chip.textContent).toContain("Cancel");

      // Esc cancels in every mode.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape", code: "Escape" }));
      });
      expect(host.querySelector('[data-testid="surface-snip"]')).toBeNull();
      expect(askBtn.getAttribute("aria-pressed")).toBe("false");

      // Clicking Cancel in the chip also cancels cleanly.
      await act(async () => {
        askBtn.click();
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="surface-snip-cancel"]')!.click();
      });
      expect(host.querySelector('[data-testid="surface-snip"]')).toBeNull();
      expect(askBtn.getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("box-selects an area, outlines it, captures screenshot + inspect elements, and sends one tracked message to the owning agent", async () => {
    const tabs: WorkspaceAppAgentTab[] = [
      { id: "tab-orch", title: "AudioLead", role: "Manager", role_profile: "orchestrator", team_id: "team-audio" },
    ];
    const captureSpy = vi.fn(async () => [137, 80, 78, 71, 13, 10, 26, 10]);
    const app = makeApp({
      app_id: "app-audio",
      slug: "audio-studio",
      title: "Audio Studio",
      controller_tab_id: null,
      controller_tab_title: null,
      bundled_by_team: "team-audio",
      scope: { kind: "team", team_id: "team-audio" },
    });

    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={app}
          agentTabs={tabs}
          mode="docked"
          askCaptureDeps={{
            captureWindowRegion: captureSpy,
            createThumbnail: async () => "data:image/jpeg;base64,AA==",
          }}
        />,
      );
    });

    const iframe = host.querySelector<HTMLIFrameElement>("iframe")!;
    setBox(iframe, { left: 100, top: 40, width: 800, height: 500 });

    // Stub iframe contentWindow so domios:inspect replies with Braille's snapshot format.
    const fakeFrameWindow = {
      postMessage: (msg: Record<string, unknown>) => {
        if (msg?.type === "domios:inspect" && typeof msg.requestId === "string") {
          window.dispatchEvent(
            new MessageEvent("message", {
              source: fakeFrameWindow as unknown as MessageEventSource,
              origin: "http://127.0.0.1:45123",
              data: {
                protocol: "domios.app/1",
                type: "domios:inspect-result",
                requestId: msg.requestId,
                ok: true,
                snapshot: {
                  tree: [
                    {
                      role: "button",
                      name: "Normalize gain",
                      agent_id: "normalize-btn",
                      bounds: { x: 15, y: 12, w: 12, h: 6 },
                    },
                  ],
                },
              },
            }),
          );
        }
      },
    };
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeFrameWindow });

    // Press Ask -> hint appears and iframe is pointer-shielded.
    const askBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]')!;
    await act(async () => {
      askBtn.click();
    });
    const overlay = host.querySelector<HTMLElement>('[data-testid="surface-snip"]')!;
    expect(overlay).not.toBeNull();
    expect(overlay.textContent).toContain(APP_AREA_ASK_CHIP_HINT);
    expect(overlay.textContent).toContain("Cancel");
    expect(iframe.style.pointerEvents).toBe("none");

    // Drag selection -> capture + inspect run, outlined SnipFrame & shared PointAndAsk open.
    await dragSelection(overlay, { x: 80, y: 50 }, { x: 400, y: 200 });
    await flushAsync();

    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(captureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        x: 180,
        y: 90,
        width: 320,
        height: 150,
      }),
    );
    expect(invokeCalls.filter((c) => c.cmd === "save_clipboard_image")).toHaveLength(0);
    expect(host.querySelector('[data-testid="surface-snip-frame"]')).not.toBeNull();
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('[data-testid="attachment-chip"]')).not.toBeNull();

    // Type verbatim question and press Enter -> persists PNG only now and posts structured payload to host route.
    const editor = dialog.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your question"]')!;
    await act(async () => {
      setTextareaValue(editor, "Please align this gain button.");
    });
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter" }));
    });
    await flushAsync();

    const savedImages = invokeCalls.filter((c) => c.cmd === "save_clipboard_image");
    expect(savedImages).toHaveLength(1);
    expect(invokeCalls.filter((c) => c.cmd === "chat_send_text")).toHaveLength(0);
    expect(askCalls).toHaveLength(1);
    expect(askCalls[0].appId).toBe("app-audio");
    expect(askCalls[0].req).toEqual({
      question: "Please align this gain button.",
      region: {
        x: 80,
        y: 50,
        width: 320,
        height: 150,
        frame_width: 800,
        frame_height: 500,
        x_pct: 10,
        y_pct: 10,
        w_pct: 40,
        h_pct: 30,
      },
      elements: [
        { role: "button", name: "Normalize gain", agent_id: "normalize-btn" },
      ],
      elements_truncated: 0,
      state: { view: "timeline", playhead: "00:12" },
      screenshot_path: "/tmp/domios/images/app-snip.png",
      target_tab_id: "tab-orch",
      use_general: false,
    });
  });

  it("cancels on Escape with a non-empty draft without persisting the screenshot or sending", async () => {
    const tabs: WorkspaceAppAgentTab[] = [{ id: "tab-studio", title: "Studio" }];
    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={makeApp()}
          agentTabs={tabs}
          askCaptureDeps={{
            captureWindowRegion: async () => [137, 80, 78, 71],
            createThumbnail: async () => "data:image/jpeg;base64,AA==",
          }}
        />,
      );
    });
    const iframe = host.querySelector<HTMLIFrameElement>("iframe")!;
    setBox(iframe, { left: 0, top: 0, width: 800, height: 500 });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]')!.click();
    });
    await dragSelection(host.querySelector<HTMLElement>('[data-testid="surface-snip"]')!, { x: 20, y: 20 }, { x: 220, y: 140 });
    await flushAsync();

    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your question"]')!;
    await act(async () => {
      setTextareaValue(editor, "Draft that gets cancelled");
    });
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape", code: "Escape" }));
    });
    await flushAsync();

    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="surface-snip-frame"]')).toBeNull();
    expect(invokeCalls.filter((c) => c.cmd === "save_clipboard_image")).toHaveLength(0);
    expect(invokeCalls.filter((c) => c.cmd === "chat_send_text")).toHaveLength(0);
    expect(askCalls).toHaveLength(0);
  });

  it("for unowned apps without a native capture port, shows quiet note, offers General, and sends bounds + question", async () => {
    const general: WorkspaceAppAgentTab = {
      id: "tab-gen",
      title: "General",
      role: "Manager",
      role_profile: "general_agent",
      protected: true,
    };
    const app = makeApp({
      controller_tab_id: null,
      controller_tab_title: null,
      scope: { kind: "general" },
      state: null,
    });

    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={app}
          agentTabs={[]}
          generalTab={general}
          askCaptureDeps={{ captureWindowRegion: null }}
        />,
      );
    });
    const iframe = host.querySelector<HTMLIFrameElement>("iframe")!;
    setBox(iframe, { left: 0, top: 0, width: 800, height: 500 });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]')!.click();
    });
    await dragSelection(host.querySelector<HTMLElement>('[data-testid="surface-snip"]')!, { x: 40, y: 30 }, { x: 240, y: 180 });
    await flushAsync();

    expect(host.querySelector('[data-testid="workspace-app-ask-unowned"]')?.textContent).toContain("No agent owns this app.");
    expect(host.querySelector('[data-testid="workspace-app-ask-no-screenshot"]')?.textContent).toContain(APP_ASK_NO_SCREENSHOT_NOTE);
    expect(host.querySelector('[data-testid="attachment-chip"]')).toBeNull();

    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your question"]')!;
    await act(async () => {
      setTextareaValue(editor, "Why is this panel empty?");
    });
    // Send is disabled until the user chooses General.
    expect(host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')?.disabled).toBe(true);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-use-general"]')!.click();
    });
    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter" }));
    });
    await flushAsync();

    expect(invokeCalls.filter((c) => c.cmd === "chat_send_text")).toHaveLength(0);
    expect(askCalls).toHaveLength(1);
    expect(askCalls[0].appId).toBe("app-video");
    expect(askCalls[0].req.target_tab_id).toBe("tab-gen");
    expect(askCalls[0].req.use_general).toBe(true);
    expect(askCalls[0].req.screenshot_path).toBeNull();
    expect(askCalls[0].req.region).toMatchObject({ x: 40, y: 30, width: 200, height: 150 });
    expect(askCalls[0].req.question).toBe("Why is this panel empty?");
  });

  it("toggles Ask via Ctrl+Shift+A only on the focused app chrome and via verified domios:ask-shortcut from its iframe", async () => {
    const tabs: WorkspaceAppAgentTab[] = [{ id: "tab-studio", title: "Studio" }];
    const appA = makeApp({ app_id: "app-a", title: "App A" });
    const appB = makeApp({ app_id: "app-b", title: "App B" });

    await act(async () => {
      root.render(
        <>
          <WorkspaceAppView app={appA} agentTabs={tabs} mode="full" />
          <WorkspaceAppView app={appB} agentTabs={tabs} mode="docked" />
        </>,
      );
    });

    const views = host.querySelectorAll<HTMLElement>('[data-testid="workspace-app-view"]');
    expect(views).toHaveLength(2);
    const viewA = views[0];
    const viewB = views[1];

    // Focus host chrome in docked App B -> Ctrl+Shift+A (non-Latin key) toggles Ask only on App B.
    const hideBtnB = viewB.querySelector<HTMLButtonElement>('[data-testid="workspace-app-hide-btn"]')!;
    hideBtnB.focus();
    await act(async () => {
      hideBtnB.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          code: "KeyA",
          key: "Ф",
          ctrlKey: true,
          shiftKey: true,
        }),
      );
    });
    expect(viewA.querySelector('[data-testid="surface-snip"]')).toBeNull();
    expect(viewB.querySelector('[data-testid="surface-snip"]')).not.toBeNull();

    // Pressing Ctrl+Shift+A again toggles Ask back off on App B.
    await act(async () => {
      viewB.querySelector<HTMLElement>('[data-testid="surface-snip"]')!.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          code: "KeyA",
          key: "A",
          ctrlKey: true,
          shiftKey: true,
        }),
      );
    });
    expect(viewB.querySelector('[data-testid="surface-snip"]')).toBeNull();

    // Iframe-forwarded domios:ask-shortcut verifies event.source and toggles Ask for App A only.
    const iframeA = viewA.querySelector<HTMLIFrameElement>("iframe")!;
    const fakeFrameA = { postMessage: vi.fn() };
    Object.defineProperty(iframeA, "contentWindow", { configurable: true, value: fakeFrameA });

    // Spoofed source is ignored.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: { postMessage: vi.fn() } as unknown as MessageEventSource,
          data: { protocol: "domios.app/1", type: "domios:ask-shortcut" },
        }),
      );
    });
    expect(viewA.querySelector('[data-testid="surface-snip"]')).toBeNull();

    // Authentic source toggles Ask on and then off.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameA as unknown as MessageEventSource,
          origin: "http://127.0.0.1:45123",
          data: { protocol: "domios.app/1", type: "domios:ask-shortcut" },
        }),
      );
    });
    expect(viewA.querySelector('[data-testid="surface-snip"]')).not.toBeNull();
    expect(viewB.querySelector('[data-testid="surface-snip"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameA as unknown as MessageEventSource,
          origin: "http://127.0.0.1:45123",
          data: { protocol: "domios.app/1", type: "domios:ask-shortcut" },
        }),
      );
    });
    expect(viewA.querySelector('[data-testid="surface-snip"]')).toBeNull();
  });
});
