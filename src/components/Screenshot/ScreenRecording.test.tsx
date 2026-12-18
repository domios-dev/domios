import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerActions, SCREEN_RECORDING_ACTION } from "../../lib/mentionSources/actions";
import type { NativeRecordingUpdate } from "../../lib/screenshot/recordingModel";
import {
  requestScreenRecordingToggle,
  SCREENSHOT_ATTACH_EVENT,
} from "../../lib/screenshot/screenshotCapability";
import { RecordingStopPill } from "./RecordingStopPill";
import { useScreenRecording } from "./useScreenRecording";

const native = vi.hoisted(() => ({
  begin: vi.fn(async (_args: unknown) => ({ kind: "overlay" as const, sessionId: "s1" })),
  stop: vi.fn(async (_args: unknown) => {}),
  setGlobalHotkey: vi.fn(async (shortcut: string) => ({ status: "ok" as const, shortcut, message: null })),
  hotkey: null as null | (() => void),
  state: null as null | ((update: NativeRecordingUpdate) => void),
}));

vi.mock("../../lib/nativeBridge", () => ({
  nativeBridge: {
    screenshot: { begin: native.begin },
    screenRecording: {
      stop: native.stop,
      setGlobalHotkey: native.setGlobalHotkey,
      onGlobalHotkey: async (handler: () => void) => { native.hotkey = handler; return () => {}; },
      onState: async (handler: (update: NativeRecordingUpdate) => void) => { native.state = handler; return () => {}; },
    },
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const activate = vi.fn();

function Host() {
  useScreenRecording({
    bindings: {},
    resolveDestination: (tabId) => tabId ?? "chat-1",
    activateTargetTab: activate,
    onPermissionRequired: () => {},
  });
  return null;
}

beforeEach(async () => {
  vi.clearAllMocks();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

it("selects, records, stops on the second press and puts the clip into that chat", async () => {
  const delivered = vi.fn();
  const onAttach = (event: Event) => delivered((event as CustomEvent).detail);
  window.addEventListener(SCREENSHOT_ATTACH_EVENT, onAttach);
  await act(async () => root.render(<Host />));
  expect(native.setGlobalHotkey).toHaveBeenCalledWith(expect.stringMatching(/\+5$/));

  await act(async () => requestScreenRecordingToggle({ tabId: "chat-2" }));
  expect(native.begin).toHaveBeenCalledWith(expect.objectContaining({ tabId: "chat-2", record: true }));

  await act(async () => native.state!({ phase: "recording", tabId: "chat-2" }));
  await act(async () => native.hotkey!());
  expect(native.stop).toHaveBeenCalledWith({ discard: false });
  expect(native.begin).toHaveBeenCalledTimes(1);

  await act(async () => native.state!({ phase: "finished", tabId: "chat-2", path: "/tmp/clip.mp4" }));
  expect(activate).toHaveBeenCalledWith("chat-2");
  expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ tabId: "chat-2", path: "/tmp/clip.mp4" }));
  window.removeEventListener(SCREENSHOT_ATTACH_EVENT, onAttach);
});

it("offers stop and discard as named controls with the elapsed time", async () => {
  vi.useFakeTimers();
  const onStop = vi.fn();
  const onDiscard = vi.fn();
  try {
    await act(async () => root.render(<RecordingStopPill onStop={onStop} onDiscard={onDiscard} />));
    await act(async () => vi.advanceTimersByTime(65_000));
    expect(document.querySelector('[role="timer"]')!.textContent).toBe("1:05");
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop recording"]')!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Discard recording"]')!.disabled).toBe(true);
    expect(onDiscard).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("lists screen recording in the composer menu with its live chord, only where it can record", () => {
  const rows = composerActions("scr", { mac: false, screenRecordingAvailable: true });
  expect(rows.map((row) => row.id)).toContain(SCREEN_RECORDING_ACTION);
  expect(rows.find((row) => row.id === SCREEN_RECORDING_ACTION)!.shortcutCaps).toEqual(["Alt", "5"]);
  expect(composerActions("", { mac: false }).map((row) => row.id)).not.toContain(SCREEN_RECORDING_ACTION);
  const rebound = composerActions("", { mac: false, screenRecordingAvailable: true, bindings: { screen_recording: "Ctrl+Alt+R" } });
  expect(rebound.find((row) => row.id === SCREEN_RECORDING_ACTION)!.shortcutCaps).toEqual(["Ctrl", "Alt", "R"]);
});
