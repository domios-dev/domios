import type { TransportClient } from "./transportClient";
import { handleNeighborLink } from "./notificationActions";
import type { NativeRecordingUpdate } from "./screenshot/recordingModel";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { TrayIcon } from "@tauri-apps/api/tray";
import { open, save, type OpenDialogOptions, type SaveDialogOptions } from "@tauri-apps/plugin-dialog";

export type NativeUnsubscribe = () => void;
export const TEAM_FILE_OPENED_EVENT = "team-file-opened";
export type NotificationPermission = "granted" | "denied" | "prompt" | "unknown";
export type LocalRecordingCommand =
  | "local_recording_status" | "local_recording_set_enabled"
  | "local_recording_select_devices" | "local_recording_input_devices"
  | "local_recording_capture_stopped" | "local_recording_cancel"
  | "local_recording_manual_capture" | "local_recording_save_clip"
  | "local_recording_discard_clip" | "local_recording_commit";
export type FileDropEvent =
  | { type: "enter" | "drop"; paths: string[]; position: { x: number; y: number } }
  | { type: "over"; position: { x: number; y: number } }
  | { type: "leave" };

declare global {
  interface Window {
    __DOMIOS_NATIVE_DROP_POSITION_IS_PHYSICAL__?: boolean;
  }
}

export function nativeDropPositionToClient(
  position: { x: number; y: number },
  isPhysical: boolean,
  devicePixelRatio: number,
): { x: number; y: number } {
  if (!isPhysical || !Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) return position;
  return { x: position.x / devicePixelRatio, y: position.y / devicePixelRatio };
}

export type NativeOutputFlowUpdate =
  | { action: "rendered"; tab_id: string; pty_id: string; attachment: string; offset: number; attach: boolean }
  | { action: "detach"; pty_id: string; attachment: string }
  | { action: "detach_all" };

export interface NativeBridge {
  terminalOutputFlow?: (update: NativeOutputFlowUpdate) => Promise<boolean>;
  terminalOutputFocus?: (handler: (focused: boolean) => void) => NativeUnsubscribe;
  windowFocus?: (handler: (focused: boolean) => void) => NativeUnsubscribe;
  localRecording?: Record<LocalRecordingCommand, (args: Record<string, unknown>) => Promise<unknown>>;
  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    show(): Promise<void>;
    focus(): Promise<void>;
    startDragging(): Promise<void>;
    isMaximized(): Promise<boolean>;
    isFocused(): Promise<boolean>;
    title(): Promise<string>;
    onWindowStateChange(
      handler: (state: { maximized: boolean; focused: boolean }) => void,
    ): Promise<NativeUnsubscribe>;
  } | undefined;
  tray: { setVisible(id: string, visible: boolean): Promise<void> } | undefined;
  dialogs: {
    open(options?: OpenDialogOptions): Promise<string | string[] | null>;
    save(options?: SaveDialogOptions): Promise<string | null>;
  } | undefined;
  notificationPermission: {
    state(): Promise<NotificationPermission>;
    request(enabling?: boolean): Promise<NotificationPermission>;
  } | undefined;
  updater: {
    check(force?: boolean, channel?: string, retireErrorRevision?: string | null): Promise<unknown>;
    status(): Promise<unknown>;
    install(channel?: string, retry?: boolean): Promise<{ status: string }>;
  } | undefined;
  deepLinks: { subscribe(handler: (urls: string[]) => void): Promise<NativeUnsubscribe> } | undefined;
  /** `.team` packages the OS opened Domios with, delivered once each, including one waiting from before the subscription. */
  openedTeamFiles: { subscribe(handler: (path: string) => void): Promise<NativeUnsubscribe> } | undefined;
  clipboardFilePaths(): Promise<string[]>;
  materializeDroppedFiles(paths: string[]): Promise<string[]>;
  captureWindowRegion?: (rect: {
    x: number;
    y: number;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
  }) => Promise<number[]>;
  screenshot: {
    /** `record` turns the confirmed selection into a screen recording instead of a still. */
    begin(args: { tabId: string | null; hideDomios: boolean; fromGlobalHotkey: boolean; record?: boolean }): Promise<
      | { kind: "overlay"; sessionId: string }
      | { kind: "captured"; path: string }
      | { kind: "cancelled" }
      | { kind: "permission_required"; settingsUrl: string }
      | { kind: "error"; message: string }
    >;
    sessionState(args: { sessionId: string; monitorId: string; slot?: number }): Promise<{
      sessionId: string;
      monitor: { id: string; name: string; x: number; y: number; width: number; height: number; scaleFactor: number; isPrimary: boolean };
      windows: Array<{ id: string; title: string; x: number; y: number; width: number; height: number; isDomios: boolean }>;
      hideDomios: boolean;
      paintVisibleWhileCloaked: boolean;
    }>;
    monitorImage(args: { sessionId: string; monitorId: string }): Promise<ArrayBuffer | Uint8Array | number[]>;
    focusMonitor(args: { sessionId: string; monitorId: string }): Promise<void>;
    overlayReady(args: { sessionId: string; monitorId: string }): Promise<boolean>;
    confirm(args: { sessionId: string; monitorId: string; x: number; y: number; width: number; height: number }): Promise<string>;
    cancel(args: { sessionId: string }): Promise<void>;
    setGlobalHotkey(shortcut: string): Promise<{ status: "ok" | "disabled" | "conflict" | "unsupported" | "error"; shortcut: string; message: string | null }>;
    requestPermission(): Promise<boolean>;
    onGlobalHotkey(handler: () => void): Promise<NativeUnsubscribe>;
    onCaptured(handler: (payload: { tabId: string | null; path: string; fromGlobalHotkey?: boolean }) => void): Promise<NativeUnsubscribe>;
    onSessionStart(handler: (payload: { sessionId: string; assignments: Array<{ slot: number; monitorId: string }> }) => void): Promise<NativeUnsubscribe>;
    onReveal(handler: (payload: { sessionId: string }) => void): Promise<NativeUnsubscribe>;
    onClear(handler: (payload: { sessionId?: string }) => void): Promise<NativeUnsubscribe>;
  } | undefined;
  screenRecording: {
    stop(args: { discard: boolean }): Promise<void>;
    setGlobalHotkey(shortcut: string): Promise<{ status: "ok" | "disabled" | "conflict" | "unsupported" | "error"; shortcut: string; message: string | null }>;
    onGlobalHotkey(handler: () => void): Promise<NativeUnsubscribe>;
    onState(handler: (update: NativeRecordingUpdate) => void): Promise<NativeUnsubscribe>;
  } | undefined;
  screenCapture: { capture(): Promise<MediaStream> } | undefined;
  fileDrop: { subscribe(handler: (event: FileDropEvent) => void): Promise<NativeUnsubscribe> } | undefined;
  resizeEvents: {
    onStart(handler: () => void): NativeUnsubscribe;
    onCommit(handler: () => void): NativeUnsubscribe;
  } | undefined;
  readClipboardText(): Promise<string>;
  readClipboard(): Promise<ClipboardItems>;
  openUrl(url: string, application?: "tailscale"): Promise<void>;
  openFolder(path: string): Promise<void>;
  revealFile(path: string): Promise<void>;
  autostart: { get(): Promise<boolean>; set(enabled: boolean): Promise<void> } | undefined;
  windowsBuildNumber(): Promise<number>;
  restartApp(): Promise<void>;
}

export class NativeCapabilityUnavailable extends Error {
  constructor(capability: string) {
    super(`Native capability unavailable: ${capability}`);
    this.name = "NativeCapabilityUnavailable";
  }
}

function permission(value: unknown): NotificationPermission {
  return value === "granted" || value === "denied" || value === "prompt" ? value : "unknown";
}

let daemonTransport: TransportClient | undefined;
export function bindNativeBridgeTransport(client: TransportClient): void {
  daemonTransport = client;
}

async function recordingSetup(action: string, args: Record<string, unknown>): Promise<unknown> {
  if (!daemonTransport) throw new NativeCapabilityUnavailable("local recording requires HTTP transport");
  return daemonTransport.localJson("POST", "/api/plugins/recording-setup", { ...args, action });
}

/** One native registration per event for the app's lifetime; mounts and tab switches only join or leave in process. */
function nativeEventFanout<T>(name: string, register: (emit: (value: T) => void) => Promise<unknown>) {
  const handlers = new Set<(value: T) => void>();
  let registered: Promise<unknown> | null = null;
  return (handler: (value: T) => void): NativeUnsubscribe => {
    handlers.add(handler);
    registered ??= register((value) => { for (const each of [...handlers]) each(value); }).catch((error: unknown) => {
      registered = null;
      console.warn(`Native ${name} subscription failed`, error);
    });
    return () => { handlers.delete(handler); };
  };
}

export function createNativeBridge(native: boolean = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window, platform = typeof navigator === "undefined" ? "" : navigator.platform): NativeBridge {
  const outputFlowEnabled = native && !platform.startsWith("Win");
  const unavailable = (name: string): never => { throw new NativeCapabilityUnavailable(name); };
  const terminalFocus = nativeEventFanout<boolean>("terminal focus", emit => getCurrentWindow().onFocusChanged(event => emit(event.payload)));
  const fileDrop = nativeEventFanout<FileDropEvent>("file drop", (emit) =>
    getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "leave") {
        emit(payload);
        return;
      }
      // Wry reports physical pixels on WebView2 and logical coordinates on AppKit and GTK.
      const position = nativeDropPositionToClient(
        payload.position,
        window.__DOMIOS_NATIVE_DROP_POSITION_IS_PHYSICAL__ === true,
        window.devicePixelRatio,
      );
      emit({ ...payload, position });
    }),
  );
  const resizeStart = nativeEventFanout<void>("resize", (emit) => listen("terminal-window-resize-start", () => emit()));
  const resizeCommit = nativeEventFanout<void>("resize", (emit) => listen("terminal-window-resize-commit", () => emit()));
  const clipboard = () => {
    if (!globalThis.navigator?.clipboard) return unavailable("browser clipboard");
    return globalThis.navigator.clipboard;
  };
  return {
    terminalOutputFlow: outputFlowEnabled ? (update) => invoke<boolean>("native_terminal_output_flow", { update }) : undefined,
    terminalOutputFocus: outputFlowEnabled ? terminalFocus : undefined,
    windowFocus: native ? terminalFocus : undefined,
    localRecording: native ? {
      local_recording_status: ({ pluginId }) => recordingSetup("status", { pluginId }),
      local_recording_set_enabled: ({ pluginId, enabled }) => recordingSetup("enable", { pluginId, enabled }),
      local_recording_select_devices: ({ pluginId, inputId, collectionId, microphoneId }) =>
        recordingSetup("select", { pluginId, devices: { inputId, collectionId, microphoneId } }),
      local_recording_input_devices: ({ pluginId }) => recordingSetup("inputs", { pluginId }),
      local_recording_capture_stopped: (args) => invoke("local_recording_capture_stopped", args),
      local_recording_cancel: (args) => invoke("local_recording_cancel", args),
      local_recording_manual_capture: (args) => invoke("local_recording_manual_capture", args),
      local_recording_save_clip: (args) => invoke("local_recording_save_clip", args),
      local_recording_discard_clip: (args) => invoke("local_recording_discard_clip", args),
      local_recording_commit: (args) => invoke("local_recording_commit", args),
    } : undefined,
    window: native ? {
      minimize: () => getCurrentWindow().minimize(),
      toggleMaximize: () => getCurrentWindow().toggleMaximize(),
      close: () => getCurrentWindow().close(),
      show: () => getCurrentWindow().show(),
      focus: () => getCurrentWindow().setFocus(),
      startDragging: () => getCurrentWindow().startDragging(),
      isMaximized: () => getCurrentWindow().isMaximized(),
      isFocused: () => getCurrentWindow().isFocused(),
      title: () => getCurrentWindow().title(),
      async onWindowStateChange(handler) {
        const win = getCurrentWindow();
        let disposed = false;
        let state = {
          maximized: await win.isMaximized().catch(() => false),
          focused: await win.isFocused().catch(() => true),
        };
        const emitIfChanged = (next: { maximized: boolean; focused: boolean }) => {
          if (disposed) return;
          if (next.maximized === state.maximized && next.focused === state.focused) return;
          state = next;
          handler(state);
        };
        const unlistenResize = await win.onResized(() => {
          void win
            .isMaximized()
            .then((maximized) => {
              emitIfChanged({ maximized, focused: state.focused });
            })
            .catch(() => {});
        });
        if (disposed) {
          unlistenResize();
          return () => {};
        }
        let unlistenFocus: NativeUnsubscribe;
        try {
          unlistenFocus = await win.onFocusChanged((event) => {
            emitIfChanged({ maximized: state.maximized, focused: Boolean(event.payload) });
          });
        } catch (error) {
          unlistenResize();
          throw error;
        }
        if (disposed) {
          unlistenResize();
          unlistenFocus();
          return () => {};
        }
        return () => {
          disposed = true;
          unlistenResize();
          unlistenFocus();
        };
      },
    } : undefined,
    tray: native ? {
      async setVisible(id, visible) {
        const tray = await TrayIcon.getById(id);
        if (!tray) return unavailable("tray");
        await tray.setVisible(visible);
      },
    } : undefined,
    dialogs: native ? { open, save } : undefined,
    notificationPermission: native ? {
      state: async () => permission(await invoke("notify_permission_state")),
      request: async (enabling = true) => permission(await invoke("establish_notify_permission", { enabling })),
    } : undefined,
    updater: native ? {
      check: (force = false, channel?: string, retireErrorRevision?: string | null) => invoke("check_for_update", { force, channel, retireErrorRevision }),
      status: () => invoke("get_update_status"),
      install: (channel?: string, retry?: boolean) => invoke("install_app_update", retry ? { channel, retry } : { channel }),
    } : undefined,
    deepLinks: undefined,
    openedTeamFiles: native ? {
      async subscribe(handler) {
        const take = () => invoke<string | null>("take_opened_team_file").then((path) => { if (path) handler(path); });
        // Listening before the first take means a package that lands in between still wakes a take.
        const unlisten = await listen(TEAM_FILE_OPENED_EVENT, () => {
          take().catch((error: unknown) => console.warn("Opened team file could not be taken", error));
        });
        try {
          await take();
        } catch (error) {
          unlisten();
          throw error;
        }
        return unlisten;
      },
    } : undefined,
    async clipboardFilePaths() { if (!native) return unavailable("clipboard file paths"); return invoke("read_clipboard_files"); },
    async materializeDroppedFiles(paths) { if (!native) return unavailable("native file drop"); return invoke("materialize_dropped_files", { paths }); },
    captureWindowRegion: native ? (rect) => invoke<number[]>("capture_window_region", rect) : undefined,
    screenshot: native ? {
      begin: (args) => invoke("screenshot_begin", args),
      sessionState: (args) => invoke("screenshot_session_state", args),
      monitorImage: (args) => invoke("screenshot_monitor_image", args),
      focusMonitor: (args) => invoke("screenshot_focus_monitor", args),
      overlayReady: (args) => invoke("screenshot_overlay_ready", args),
      confirm: (args) => invoke("screenshot_confirm", args),
      cancel: (args) => invoke("screenshot_cancel", args),
      setGlobalHotkey: (shortcut) => invoke("screenshot_set_global_hotkey", { shortcut }),
      requestPermission: () => invoke("screenshot_request_permission"),
      onGlobalHotkey: (handler) => listen("screenshot-global-hotkey", () => handler()),
      onCaptured: (handler) => listen<{ tabId: string | null; path: string; fromGlobalHotkey?: boolean }>("screenshot-captured", (event) => handler(event.payload)),
      onSessionStart: (handler) => listen<{ sessionId: string; assignments: Array<{ slot: number; monitorId: string }> }>("screenshot-session-start", (event) => handler(event.payload)),
      onReveal: (handler) => listen<{ sessionId: string }>("screenshot-reveal", (event) => handler(event.payload)),
      onClear: (handler) => listen<{ sessionId?: string }>("screenshot-clear", (event) => handler(event.payload ?? {})),
    } : undefined,
    screenRecording: native ? {
      stop: (args) => invoke("screen_record_stop", args),
      setGlobalHotkey: (shortcut) => invoke("screen_record_set_global_hotkey", { shortcut }),
      onGlobalHotkey: (handler) => listen("screen-record-global-hotkey", () => handler()),
      onState: (handler) => listen<NativeRecordingUpdate>("screen-record-state", (event) => handler(event.payload)),
    } : undefined,
    screenCapture: typeof globalThis.navigator?.mediaDevices?.getDisplayMedia === "function" ? {
      capture: () => navigator.mediaDevices.getDisplayMedia({ video: true }),
    } : undefined,
    fileDrop: native ? { subscribe: (handler) => Promise.resolve(fileDrop(handler)) } : undefined,
    resizeEvents: native ? { onStart: resizeStart, onCommit: resizeCommit } : undefined,
    readClipboardText: () => native ? invoke("read_clipboard_text") : clipboard().readText(),
    readClipboard: () => clipboard().read(),
    async openUrl(url, application) {
      if (handleNeighborLink(url)) return;
      if (native) return invoke("open_url", { url, ...(application && { application }) });
      if (/^(?:mailto|tel):/i.test(url) && typeof document !== "undefined" && document.body) {
        const link = document.createElement("a");
        link.href = url;
        link.rel = "noopener noreferrer";
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        link.remove();
        return;
      }
      globalThis.window.open(url, "_blank", "noopener,noreferrer");
    },
    async openFolder(path) { if (!native) return unavailable("open folder"); return invoke("open_folder", { path }); },
    async revealFile(path) { if (!native) return unavailable("reveal file"); return invoke("reveal_file", { path }); },
    autostart: native ? {
      get: () => invoke("get_autostart_enabled"),
      set: (enabled) => invoke("set_autostart_enabled", { enabled }),
    } : undefined,
    async windowsBuildNumber() { if (!native) return unavailable("Windows build number"); return invoke("get_windows_build_number"); },
    async restartApp() {
      if (!daemonTransport) return unavailable("daemon restart requires HTTP transport");
      await daemonTransport.localJson("POST", "/api/app/restart");
    },
  };
}

export const nativeBridge: NativeBridge = createNativeBridge();

export async function nativeFolderDialog(options: { directory: true; multiple: false; title: string }): Promise<string | null> {
  if (!nativeBridge.dialogs) throw new NativeCapabilityUnavailable("folder picker");
  const folder = await nativeBridge.dialogs.open(options);
  return typeof folder === "string" ? folder : null;
}
