import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nativeState = vi.hoisted(() => ({
  window: {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
    focus: vi.fn(async () => {}),
    startDragging: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    isFocused: vi.fn(async () => true),
    title: vi.fn(async () => "Demo App"),
    onWindowStateChange: vi.fn(async (_handler: (state: { maximized: boolean; focused: boolean }) => void) => () => {}),
  },
}));

vi.mock("../../lib/nativeBridge", async (original) => {
  const mod = await original<typeof import("../../lib/nativeBridge")>();
  return {
    ...mod,
    nativeBridge: {
      ...mod.nativeBridge,
      get window() {
        return nativeState.window;
      },
    },
  };
});

vi.mock("../../lib/keybindings", async (original) => ({
  ...(await original<typeof import("../../lib/keybindings")>()),
  isMac: false,
}));

import { useWindowFrameState, WindowControls } from "./WindowControls";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mounted: { host: HTMLElement; root: Root } | null = null;

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
  });
  return mounted.host;
}

async function unmountNode() {
  if (!mounted) return;
  await act(async () => {
    mounted!.root.unmount();
  });
  mounted.host.remove();
  mounted = null;
}

beforeEach(() => {
  vi.clearAllMocks();
  nativeState.window.isMaximized.mockResolvedValue(false);
  nativeState.window.isFocused.mockResolvedValue(true);
  nativeState.window.onWindowStateChange.mockResolvedValue(() => {});
});

afterEach(async () => {
  await unmountNode();
});

describe("WindowControls", () => {
  it("invokes minimize, toggleMaximize, and close handlers and swaps Maximize/Restore glyph and label", async () => {
    const onMinimize = vi.fn();
    const onToggleMaximize = vi.fn();
    const onClose = vi.fn();

    const host = await renderNode(
      <WindowControls
        variant="detached"
        platformOverride="windows"
        maximized={false}
        focused={true}
        onMinimize={onMinimize}
        onToggleMaximize={onToggleMaximize}
        onClose={onClose}
      />,
    );

    const wrapper = host.querySelector<HTMLElement>(".ct-win-controls")!;
    expect(wrapper.getAttribute("data-first-run-allowed")).toBe("true");
    expect(wrapper.getAttribute("data-focused")).toBe("true");

    const minBtn = host.querySelector<HTMLButtonElement>('[data-testid="window-control-minimize"]')!;
    const maxBtn = host.querySelector<HTMLButtonElement>('[data-testid="window-control-maximize"]')!;
    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="window-control-close"]')!;

    expect(minBtn.getAttribute("aria-label")).toBe("Minimize");
    expect(minBtn.getAttribute("title")).toBe("Minimize");
    expect(maxBtn.getAttribute("aria-label")).toBe("Maximize");
    expect(maxBtn.getAttribute("title")).toBe("Maximize");
    expect(maxBtn.getAttribute("data-maximized")).toBe("false");
    expect(maxBtn.querySelector('rect[width="9"][height="9"]')).not.toBeNull();
    expect(maxBtn.querySelector("path")).toBeNull();
    expect(closeBtn.getAttribute("aria-label")).toBe("Close window");
    expect(closeBtn.getAttribute("title")).toBe("Close window");

    await act(async () => {
      minBtn.click();
      maxBtn.click();
      closeBtn.click();
    });
    expect(onMinimize).toHaveBeenCalledOnce();
    expect(onToggleMaximize).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    // Maximized state swaps icon and label to Restore; unfocused dims controls.
    await renderNode(
      <WindowControls
        variant="detached"
        platformOverride="windows"
        maximized={true}
        focused={false}
        closeLabel="Close"
        onMinimize={onMinimize}
        onToggleMaximize={onToggleMaximize}
        onClose={onClose}
      />,
    );

    expect(wrapper.getAttribute("data-focused")).toBe("false");
    expect(maxBtn.getAttribute("aria-label")).toBe("Restore");
    expect(maxBtn.getAttribute("title")).toBe("Restore");
    expect(maxBtn.getAttribute("data-maximized")).toBe("true");
    expect(maxBtn.querySelector('rect[width="7"][height="7"]')).not.toBeNull();
    expect(maxBtn.querySelector('path[d="M2.5 2.5V0.5h7v7h-2"]')).not.toBeNull();
    expect(closeBtn.getAttribute("aria-label")).toBe("Close");
    expect(closeBtn.getAttribute("title")).toBe("Close");
  });

  it("defaults button handlers to nativeBridge.window methods", async () => {
    const host = await renderNode(
      <WindowControls variant="detached" platformOverride="windows" maximized={false} focused={true} />,
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="window-control-minimize"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="window-control-maximize"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="window-control-close"]')!.click();
    });

    expect(nativeState.window.minimize).toHaveBeenCalledOnce();
    expect(nativeState.window.toggleMaximize).toHaveBeenCalledOnce();
    expect(nativeState.window.close).toHaveBeenCalledOnce();
  });

  it("renders macOS traffic lights with identical testids, labels, and inactive dim state", async () => {
    const onMinimize = vi.fn();
    const onToggleMaximize = vi.fn();
    const onClose = vi.fn();

    const host = await renderNode(
      <WindowControls
        variant="detached"
        platformOverride="macos"
        maximized={true}
        focused={false}
        onMinimize={onMinimize}
        onToggleMaximize={onToggleMaximize}
        onClose={onClose}
      />,
    );

    const cluster = host.querySelector<HTMLElement>(".ct-mac-lights")!;
    expect(cluster.getAttribute("data-first-run-allowed")).toBe("true");
    expect(cluster.getAttribute("data-focused")).toBe("false");

    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="window-control-close"]')!;
    const minBtn = host.querySelector<HTMLButtonElement>('[data-testid="window-control-minimize"]')!;
    const maxBtn = host.querySelector<HTMLButtonElement>('[data-testid="window-control-maximize"]')!;

    expect(closeBtn.getAttribute("aria-label")).toBe("Close window");
    expect(minBtn.getAttribute("aria-label")).toBe("Minimize");
    expect(maxBtn.getAttribute("aria-label")).toBe("Zoom");
    expect(maxBtn.getAttribute("title")).toBe("Zoom");
    expect(maxBtn.getAttribute("data-maximized")).toBe("true");

    // Unfocused and not hovered: traffic light colors dim to var(--ct-muted) and glyphs stay hidden.
    expect(closeBtn.style.backgroundColor).toBe("var(--ct-muted)");
    expect(minBtn.style.backgroundColor).toBe("var(--ct-muted)");
    expect(maxBtn.style.backgroundColor).toBe("var(--ct-muted)");
    expect(closeBtn.querySelector("svg")).toBeNull();

    await act(async () => {
      closeBtn.click();
      minBtn.click();
      maxBtn.click();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onMinimize).toHaveBeenCalledOnce();
    expect(onToggleMaximize).toHaveBeenCalledOnce();
  });

  it("tracks native state changes and browser focus/blur in useWindowFrameState", async () => {
    let emitNativeState: ((state: { maximized: boolean; focused: boolean }) => void) | null = null;
    nativeState.window.isMaximized.mockResolvedValue(true);
    nativeState.window.isFocused.mockResolvedValue(true);
    nativeState.window.onWindowStateChange.mockImplementation(async (handler) => {
      emitNativeState = handler;
      return () => {};
    });

    function Probe() {
      const state = useWindowFrameState();
      return (
        <div
          data-testid="probe"
          data-native={String(state.native)}
          data-maximized={String(state.maximized)}
          data-focused={String(state.focused)}
        />
      );
    }

    const host = await renderNode(<Probe />);
    await act(async () => {
      await Promise.resolve();
    });

    const probe = host.querySelector<HTMLElement>('[data-testid="probe"]')!;
    expect(probe.getAttribute("data-native")).toBe("true");
    expect(probe.getAttribute("data-maximized")).toBe("true");
    expect(probe.getAttribute("data-focused")).toBe("true");

    await act(async () => {
      emitNativeState?.({ maximized: false, focused: false });
    });
    expect(probe.getAttribute("data-maximized")).toBe("false");
    expect(probe.getAttribute("data-focused")).toBe("false");

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(probe.getAttribute("data-focused")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(probe.getAttribute("data-focused")).toBe("false");
  });
});
