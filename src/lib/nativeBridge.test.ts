import { readFileSync } from "node:fs";
import path from "node:path";
import type { TransportClient } from "./transportClient";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  minimize: vi.fn(),
  open: vi.fn(),
  drop: vi.fn(),
  tray: vi.fn(),
  focus: vi.fn(),
  resized: vi.fn(),
  isMaximized: vi.fn(),
  isFocused: vi.fn(),
  title: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, isTauri: () => false }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    minimize: mocks.minimize,
    onFocusChanged: mocks.focus,
    onResized: mocks.resized,
    isMaximized: mocks.isMaximized,
    isFocused: mocks.isFocused,
    title: mocks.title,
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: mocks.drop }) }));
vi.mock("@tauri-apps/api/tray", () => ({ TrayIcon: { getById: mocks.tray } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: vi.fn() }));
import { bindNativeBridgeTransport, createNativeBridge, NativeCapabilityUnavailable, TEAM_FILE_OPENED_EVENT } from "./nativeBridge";

beforeEach(() => vi.clearAllMocks());
describe("nativeBridge", () => {
  it("never creates output-flow or focus subscriptions on exempt Windows", () => {
    const bridge = createNativeBridge(true, "Win32");
    expect(bridge.terminalOutputFlow).toBeUndefined();
    expect(bridge.terminalOutputFocus).toBeUndefined();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.focus).not.toHaveBeenCalled();
  });
  it("shares authoritative native focus events between terminal attachments", () => {
    mocks.focus.mockResolvedValue(vi.fn());
    const bridge = createNativeBridge(true, "Linux x86_64");
    const first = vi.fn(), second = vi.fn();
    const leave = bridge.terminalOutputFocus!(first);
    bridge.terminalOutputFocus!(second);
    expect(mocks.focus).toHaveBeenCalledOnce();
    mocks.focus.mock.calls[0][0]({ payload: true });
    expect(first).toHaveBeenCalledWith(true);
    expect(second).toHaveBeenCalledWith(true);
    leave();
    mocks.focus.mock.calls[0][0]({ payload: false });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenLastCalledWith(false);
  });
  it("keeps renderer ACK authority native-only", async () => {
    expect(createNativeBridge(false).terminalOutputFlow).toBeUndefined();
    const update = { action: "detach_all" } as const;
    await createNativeBridge(true, "Linux x86_64").terminalOutputFlow!(update);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("native_terminal_output_flow", { update });
  });
  it("makes OS capabilities explicitly unavailable in a browser", async () => {
    const bridge = createNativeBridge(false);
    expect([bridge.window, bridge.tray, bridge.dialogs, bridge.notificationPermission, bridge.updater, bridge.deepLinks, bridge.fileDrop, bridge.resizeEvents, bridge.autostart]).toEqual(Array(9).fill(undefined));
    await expect(bridge.openFolder("/host")).rejects.toBeInstanceOf(NativeCapabilityUnavailable);
    await expect(bridge.clipboardFilePaths()).rejects.toBeInstanceOf(NativeCapabilityUnavailable);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it("uses browser clipboard APIs without invoking the host", async () => {
    const readText = vi.fn().mockResolvedValue("browser text");
    const read = vi.fn().mockResolvedValue([]);
    vi.stubGlobal("navigator", { clipboard: { readText, read } });
    const bridge = createNativeBridge(false);
    expect(await bridge.readClipboardText()).toBe("browser text");
    expect(await bridge.readClipboard()).toEqual([]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  it("routes exact local recording operations only through the desktop capability", async () => {
    expect(createNativeBridge(false).localRecording).toBeUndefined();
    const localJson = vi.fn().mockResolvedValue(42);
    bindNativeBridgeTransport({ localJson } as unknown as TransportClient);
    const recording = createNativeBridge(true).localRecording!;
    const pluginId = "selected-plugin";
    const devices = { inputId: "exact-input", collectionId: "exact-collection", microphoneId: "exact-mic" };
    await recording.local_recording_status({ pluginId });
    await recording.local_recording_set_enabled({ pluginId, enabled: true });
    await recording.local_recording_input_devices({ pluginId });
    expect(await recording.local_recording_select_devices({ pluginId, ...devices })).toBe(42);
    expect(localJson.mock.calls).toEqual([
      ["POST", "/api/plugins/recording-setup", { action: "status", pluginId }],
      ["POST", "/api/plugins/recording-setup", { action: "enable", pluginId, enabled: true }],
      ["POST", "/api/plugins/recording-setup", { action: "inputs", pluginId }],
      ["POST", "/api/plugins/recording-setup", { action: "select", pluginId, devices }],
    ]);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it("uses the native capability even for a daemon-hosted shell", async () => {
    const bridge = createNativeBridge(true);
    await bridge.window?.minimize();
    await bridge.dialogs?.open({ directory: true });
    mocks.invoke.mockResolvedValue(["/file"]);
    expect(await bridge.clipboardFilePaths()).toEqual(["/file"]);
    expect(mocks.invoke).toHaveBeenCalledWith("read_clipboard_files");
    expect(mocks.minimize).toHaveBeenCalledOnce();
    expect(mocks.open).toHaveBeenCalledWith({ directory: true });
  });
  it("preserves permission refusal and does not prompt on disable", async () => {
    mocks.invoke.mockResolvedValue("denied");
    const bridge = createNativeBridge(true);
    expect(await bridge.notificationPermission?.request(false)).toBe("denied");
    expect(mocks.invoke).toHaveBeenCalledWith("establish_notify_permission", { enabling: false });
    mocks.invoke.mockResolvedValue("unexpected");
    expect(await bridge.notificationPermission?.state()).toBe("unknown");
  });
  it("registers each native resize event once while terminals join and leave", async () => {
    const cleanup = vi.fn();
    mocks.listen.mockResolvedValue(cleanup);
    const resize = createNativeBridge(true).resizeEvents!;
    const first = vi.fn();
    const second = vi.fn();
    const leaveFirst = resize.onStart(first);
    resize.onStart(second)();
    const leaveAgain = resize.onStart(second);
    leaveFirst();
    expect(mocks.listen).toHaveBeenCalledOnce();
    const [event, callback] = mocks.listen.mock.calls[0];
    expect(event).toBe("terminal-window-resize-start");
    callback();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    leaveAgain();
    callback();
    expect(second).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
  });
  it("shares one native drag-drop registration between file drop targets", async () => {
    mocks.drop.mockResolvedValue(vi.fn());
    const fileDrop = createNativeBridge(true, "MacIntel").fileDrop!;
    const first = vi.fn();
    const second = vi.fn();
    const leave = await fileDrop.subscribe(first);
    await fileDrop.subscribe(second);
    leave();
    expect(mocks.drop).toHaveBeenCalledOnce();
    const payload = { type: "drop", paths: ["/tmp/a"], position: { x: 1, y: 2 } };
    mocks.drop.mock.calls[0][0]({ payload });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(payload);
  });
  it.each([
    { platform: "Win32", expectedPosition: { x: 10, y: 20 } },
    { platform: "MacIntel", expectedPosition: { x: 20, y: 40 } },
    { platform: "Linux x86_64", expectedPosition: { x: 20, y: 40 } },
  ])("delivers native drop positions in CSS pixels on $platform", async ({ platform, expectedPosition }) => {
    vi.stubGlobal("devicePixelRatio", 2);
    try {
      mocks.drop.mockResolvedValue(vi.fn());
      const fileDrop = createNativeBridge(true, platform).fileDrop!;
      const handler = vi.fn();
      await fileDrop.subscribe(handler);
      const payload = { type: "drop", paths: ["/tmp/a"], position: { x: 20, y: 40 } };
      mocks.drop.mock.calls[0][0]({ payload });
      expect(handler).toHaveBeenCalledExactlyOnceWith({ ...payload, position: expectedPosition });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("keeps the native updater response discriminant", async () => {
    mocks.invoke.mockResolvedValue({ status: "already_running" });
    expect(await createNativeBridge(true).updater?.install("rc")).toEqual({ status: "already_running" });
    expect(mocks.invoke).toHaveBeenCalledWith("install_app_update", { channel: "rc" });
  });
  it("delivers each opened team package once: the one waiting at subscribe, then one per wake", async () => {
    expect(createNativeBridge(false).openedTeamFiles).toBeUndefined();
    const order: string[] = [];
    const unlisten = vi.fn();
    mocks.listen.mockImplementation(async () => { order.push("listen"); return unlisten; });
    mocks.invoke.mockImplementation(async () => { order.push("take"); return order.length === 2 ? "/waiting.team" : null; });
    const handler = vi.fn();
    const stop = await createNativeBridge(true).openedTeamFiles!.subscribe(handler);
    expect(order).toEqual(["listen", "take"]);
    expect(mocks.listen).toHaveBeenCalledWith(TEAM_FILE_OPENED_EVENT, expect.any(Function));
    expect(mocks.invoke).toHaveBeenCalledWith("take_opened_team_file");
    expect(handler).toHaveBeenCalledExactlyOnceWith("/waiting.team");
    const wake = mocks.listen.mock.calls[0][1] as () => void;
    mocks.invoke.mockResolvedValueOnce("/next.team").mockResolvedValueOnce(null);
    wake();
    wake();
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    expect(handler.mock.calls).toEqual([["/waiting.team"], ["/next.team"]]);
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
    mocks.listen.mockReset();
    mocks.invoke.mockReset();
  });
  it("routes application restart over the bound daemon transport", async () => {
    const localJson = vi.fn().mockResolvedValue({ ok: true });
    const client: TransportClient = {
      json: vi.fn(), localJson, upload: vi.fn(), subscribe: vi.fn(), currentToken: () => "token", origin: () => "http://127.0.0.1:7686",
    };
    bindNativeBridgeTransport(client);
    await createNativeBridge(true).restartApp();
    expect(localJson).toHaveBeenCalledWith("POST", "/api/app/restart");
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it("offers display capture only when the browser capability exists", async () => {
    const capture = vi.fn().mockResolvedValue("stream");
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: capture } });
    expect(await createNativeBridge(false).screenCapture?.capture()).toBe("stream");
    expect(capture).toHaveBeenCalledWith({ video: true });
    vi.unstubAllGlobals();
  });
  it("exposes window state queries and combines resize/focus subscriptions", async () => {
    const unlistenResize = vi.fn();
    const unlistenFocus = vi.fn();
    mocks.isMaximized.mockResolvedValue(false);
    mocks.isFocused.mockResolvedValue(true);
    mocks.title.mockResolvedValue("PC Monitor");
    mocks.resized.mockResolvedValue(unlistenResize);
    mocks.focus.mockResolvedValue(unlistenFocus);

    const bridge = createNativeBridge(true);
    expect(await bridge.window?.isMaximized()).toBe(false);
    expect(await bridge.window?.isFocused()).toBe(true);
    expect(await bridge.window?.title()).toBe("PC Monitor");

    const handler = vi.fn();
    const unsubscribe = await bridge.window!.onWindowStateChange(handler);

    mocks.isMaximized.mockResolvedValue(true);
    mocks.resized.mock.calls[0][0]();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({ maximized: true, focused: true }));

    mocks.focus.mock.calls[0][0]({ payload: false });
    expect(handler).toHaveBeenLastCalledWith({ maximized: true, focused: false });

    unsubscribe();
    expect(unlistenResize).toHaveBeenCalledOnce();
    expect(unlistenFocus).toHaveBeenCalledOnce();
  });

  it("allows every registered native-shell command in main and detached window capabilities", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const registrationSrc = readFileSync(
      path.join(repoRoot, "src-tauri/src/command_registration.rs"),
      "utf8",
    );
    // The list ends at `])`: cfg attributes inside it contain `]` themselves.
    const handlerMatch = /tauri::generate_handler!\[([\s\S]*?)\]\s*\)/.exec(registrationSrc);
    expect(handlerMatch).not.toBeNull();
    // Every command any platform registers: a cfg attribute only narrows where it exists.
    const registered = handlerMatch![1]
      .replace(/\/\/[^\n]*/g, "")
      .replace(/#\[[^\n]*\]/g, "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => entry.split("::").pop()!)
      .sort();

    const permissionSrc = readFileSync(
      path.join(repoRoot, "src-tauri/permissions/native-shell.toml"),
      "utf8",
    );
    const allowMatch = /commands\.allow\s*=\s*\[([\s\S]*?)\]/.exec(permissionSrc);
    expect(allowMatch).not.toBeNull();
    const allowed = Array.from(allowMatch![1].matchAll(/"([^"]+)"/g), (m) => m[1]).sort();

    expect(registered).toContain("capture_window_region");
    expect(allowed).toEqual(registered);

    const defaultCap = JSON.parse(
      readFileSync(path.join(repoRoot, "src-tauri/capabilities/default.json"), "utf8"),
    ) as { windows?: string[]; webviews?: string[]; permissions?: string[] };
    // Scoped to the main webview, not its window: app surfaces are child webviews of that window.
    expect(defaultCap.webviews).toContain("main");
    expect(defaultCap.windows).toBeUndefined();
    expect(defaultCap.permissions).toContain("allow-native-shell");

    const appWindowsSrc = readFileSync(
      path.join(repoRoot, "src-tauri/src/app_windows.rs"),
      "utf8",
    );
    const detachedCapMatch = /fn detached_window_capability_json[\s\S]*?\n\}/.exec(appWindowsSrc);
    expect(detachedCapMatch).not.toBeNull();
    expect(detachedCapMatch![0]).toContain('"allow-native-shell"');
    expect(detachedCapMatch![0]).toContain('"appwin-*"');
  });
});
