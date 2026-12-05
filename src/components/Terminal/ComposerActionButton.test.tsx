import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ComposerActionButton } from "./ComposerActionButton";
import { ComposerAttachButton } from "./ComposerAttachButton";
import { ComposerScheduleButton } from "./ComposerScheduleButton";
import type { ComposerVoiceHandle } from "./voice/useComposerVoice";
import type { LiveDictation } from "./voice/useLiveDictation";
import { QUIET_DICTATION_SAMPLE } from "./voice/dictationLevelModel";
import { createDictationTransport, remoteDictationUnavailable } from "../../lib/transport/dictation";

const roots: Root[] = [];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEq<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message} (got ${String(actual)}, expected ${String(expected)})`);
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function voiceHandle(overrides: Partial<ComposerVoiceHandle> = {}): ComposerVoiceHandle {
  return {
    voice: { recording: false },
    buttonRef: { current: null },
    voiceMode: null,
    voiceBusy: false,
    bubblePose: { x: 0, y: 0, sx: 1, sy: 1 },
    isHold: false,
    isLocked: false,
    voiceActive: false,
    mainIsSend: true,
    mainTitle: "Send",
    voicePressed: false,
    cancelArmed: false,
    startVoice: async () => undefined,
    moveVoice: () => undefined,
    stopToPreview: async () => undefined,
    lockFromPointerCancel: () => undefined,
    ...overrides,
  } as unknown as ComposerVoiceHandle;
}

function dictationHandle(overrides: Partial<LiveDictation> = {}): LiveDictation {
  let active = (overrides.phase ?? "idle") !== "idle";
  return {
    phase: "idle",
    error: null,
    setup: null,
    start: async () => { active = true; },
    stop: async () => { active = false; },
    cancel: () => { active = false; },
    finishThen: () => undefined,
    compositionEnded: () => undefined,
    dismissSetup: () => undefined,
    dismissError: () => undefined,
    active: () => active,
    readLevel: () => QUIET_DICTATION_SAMPLE,
    subscribeLevel: () => () => undefined,
    ...overrides,
  };
}

async function renderButton(
  voiceUi: ComposerVoiceHandle,
  props: { dictation?: LiveDictation; dictationUnavailableReason?: string | null; onOpenLiveTranscript?: () => void; liveTranscriptOnTap?: boolean; spaceArming?: boolean; spacePop?: boolean; sendDisabled?: boolean; onSend?: () => void; onSchedule?: () => void } = {},
): Promise<{ button: HTMLButtonElement; host: HTMLDivElement; root: Root }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <ComposerActionButton
        voiceUi={voiceUi}
        dictation={props.dictation}
        dictationUnavailableReason={props.dictationUnavailableReason}
        onOpenLiveTranscript={props.onOpenLiveTranscript}
        liveTranscriptOnTap={props.liveTranscriptOnTap}
        spaceArming={props.spaceArming}
        spacePop={props.spacePop}
        sendDisabled={props.sendDisabled ?? false}
        onSend={props.onSend ?? (() => undefined)}
        onSchedule={props.onSchedule}
      />,
    );
  });
  return { button: host.querySelector('[data-testid="composer-send-button"], [data-testid="composer-voice-button"]') as HTMLButtonElement, host, root };
}

async function renderAttachButton(props: { uploading?: boolean; onClick?: () => void } = {}): Promise<{ button: HTMLButtonElement; root: Root }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<ComposerAttachButton uploading={props.uploading ?? false} onClick={props.onClick ?? (() => undefined)} />);
  });
  return { button: host.querySelector("button") as HTMLButtonElement, root };
}

async function renderScheduleButton(onSchedule: () => void): Promise<{ button: HTMLButtonElement; root: Root }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <ComposerScheduleButton onSchedule={onSchedule} />,
    );
  });
  return { button: host.querySelector('[data-testid="composer-schedule-button"]') as HTMLButtonElement, root };
}

test("send preserves label, callback, type, and interaction class", async () => {
  let sends = 0;
  const { button } = await renderButton(voiceHandle(), { onSend: () => { sends++; } });
  assert(button.type === "button", "composer action must not submit a form");
  assert(button.title === "Send", "send label changed");
  assert(button.dataset.testid === "composer-send-button", "send test id changed");
  await act(async () => button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })));
  assert(sends === 1, "send callback did not fire exactly once");
});

test("composer icon actions remain round and preserve their callbacks", async () => {
  let attaches = 0;
  const { button: attach } = await renderAttachButton({ onClick: () => { attaches++; } });
  await act(async () => attach.click());
  assert(attaches === 1, "attach callback did not fire exactly once");

  const { button: disabledAttach } = await renderAttachButton({ uploading: true });
  assert(disabledAttach.disabled, "uploading attach must remain disabled");

  let schedules = 0;
  const { button: schedule } = await renderScheduleButton(() => { schedules++; });
  await act(async () => schedule.click());
  assert(schedules === 1, "schedule callback did not fire exactly once");
});

test("send scheduling and disabled state remain unchanged", async () => {
  let schedules = 0;
  const { button } = await renderButton(voiceHandle(), {
    sendDisabled: true,
    onSchedule: () => { schedules++; },
  });
  assert(button.disabled, "disabled send must remain disabled");
  button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  assert(schedules === 1, "schedule callback did not fire");
});

test("right-clicking send opens the schedule without sending", async () => {
  let sends = 0;
  let schedules = 0;
  const { button } = await renderButton(voiceHandle(), {
    onSend: () => { sends++; },
    onSchedule: () => { schedules++; },
  });
  await act(async () => {
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 2 }));
    button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 2 }));
    button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
  });
  assert(sends === 0, "a secondary-button release must not send");
  assert(schedules === 1, "right-click must open the schedule exactly once");
});

test("voice hold starts recording and exposes lock affordance", async () => {
  let starts = 0;
  const voiceUi = voiceHandle({
    mainIsSend: false,
    mainTitle: "Hold to record voice note",
    isHold: true,
    voicePressed: true,
    voiceActive: true,
    voiceMode: "hold",
    startVoice: async () => { starts++; },
  });
  const { button } = await renderButton(voiceUi);
  assert(button.title === "Hold to record voice note", "voice label changed");
  assert(button.dataset.testid === "composer-voice-button", "voice test id changed");
  const lockPill = document.querySelector('[data-testid="composer-voice-lock-pill"]');
  assert(lockPill, "hold lock affordance missing");
  expect(lockPill.classList.contains("-translate-x-1/2")).toBe(false);
  await act(async () => button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  assert(starts === 1, "voice start callback did not fire");
});

test("locked voice stops to preview and busy voice stays disabled", async () => {
  let stops = 0;
  const { button } = await renderButton(voiceHandle({
    mainIsSend: false,
    mainTitle: "Stop and review voice note",
    isLocked: true,
    voiceActive: true,
    voiceBusy: true,
    stopToPreview: async () => { stops++; },
  }));
  assert(button.title === "Stop and review voice note", "locked voice label changed");
  assert(button.disabled, "busy voice must remain disabled");
  button.disabled = false;
  await act(async () => button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  assert(stops === 1, "locked voice stop callback did not fire");
});

test("recording pointer cancellation keeps the lock callback", async () => {
  let locks = 0;
  const { button } = await renderButton(voiceHandle({
    voice: { ...voiceHandle().voice, recording: true },
    mainIsSend: false,
    voiceMode: "hold",
    voiceActive: true,
    lockFromPointerCancel: () => { locks++; },
  }));
  await act(async () => button.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true })));
  assert(locks === 1, "recording pointer cancel did not lock");
});

function pointerEvent(type: string, init: Record<string, unknown>, timeStamp: number) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, ...init });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  return event;
}

test("remote mesh composer enables local dictation on a secure owner window and blocks unavailable contexts", async () => {
  const originalSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
  try {
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    const remoteTabId = "mesh:blackstar/elgar";
    expect(remoteDictationUnavailable(remoteTabId)).toBeNull();
    let remoteStarts = 0;
    const { button: remoteButton } = await renderButton(voiceHandle({ mainIsSend: false }), {
      dictation: dictationHandle({ start: async () => { remoteStarts++; } }),
      dictationUnavailableReason: remoteDictationUnavailable(remoteTabId),
    });
    assertEq(remoteButton.getAttribute("aria-label"), "Start dictation", "remote mic stays enabled");
    assertEq(remoteButton.getAttribute("aria-disabled"), null, "remote mic is clickable");
    await act(async () => {
      remoteButton.dispatchEvent(pointerEvent("pointerdown", {}, 1000));
      remoteButton.dispatchEvent(pointerEvent("pointerup", {}, 1100));
    });
    assertEq(remoteStarts, 1, "remote mic starts local dictation");

    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    const reason = remoteDictationUnavailable(remoteTabId);
    expect(reason).toContain("HTTPS");
    expect(() => createDictationTransport("session", remoteTabId)).toThrow("HTTPS");
    let blockedStarts = 0;
    const { button: blockedButton } = await renderButton(voiceHandle({ mainIsSend: false }), {
      dictation: dictationHandle({ start: async () => { blockedStarts++; } }),
      dictationUnavailableReason: reason,
    });
    assertEq(blockedButton.getAttribute("aria-label"), "Dictation unavailable", "unavailable mic label");
    assertEq(blockedButton.getAttribute("aria-description"), reason, "unavailable mic explains its availability");
    await act(async () => {
      blockedButton.dispatchEvent(pointerEvent("pointerdown", {}, 1000));
      blockedButton.dispatchEvent(pointerEvent("pointerup", {}, 1100));
      blockedButton.click();
    });
    assertEq(blockedStarts, 0, "unavailable mic never starts dictation");
  } finally {
    if (originalSecure) Object.defineProperty(window, "isSecureContext", originalSecure);
  }
});

test("idle dictation button keeps round chrome, bloom glyphs, and tap-to-toggle without triggering send", async () => {
  const counts = { starts: 0, stops: 0, sends: 0 };
  const dictation = dictationHandle({
    start: async () => { counts.starts++; },
    stop: async () => { counts.stops++; },
  });
  const { button } = await renderButton(voiceHandle({ mainIsSend: false }), { dictation, onSend: () => { counts.sends++; } });
  assert(button.classList.contains("ct-composer-round-button"), "idle dictation button must keep round chrome");
  assert(button.classList.contains("ct-composer-voice-bubble"), "idle dictation button must keep voice bubble class");
  assert(button.querySelector(".ct-send-bloom"), "Mic <-> Send bloom missing");
  assert(button.dataset.testid === "composer-voice-button", "voice testid missing");
  assert(button.getAttribute("aria-pressed") === "false", "idle aria-pressed must be false");

  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 1000));
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 100 }, 1100));
  });
  assertEq(counts.starts, 1, "quick tap must start dictation");
  assertEq(counts.stops, 0, "quick tap must stay active (tap-to-toggle)");

  const activeDictation = dictationHandle({
    phase: "listening",
    active: () => true,
    stop: async () => { counts.stops++; },
  });
  const { button: activeButton } = await renderButton(voiceHandle({ mainIsSend: true }), {
    dictation: activeDictation,
    onSend: () => { counts.sends++; },
  });
  assert(activeButton.dataset.testid === "composer-voice-button", "active dictation must stay voice stop button even with text");
  assert(activeButton.getAttribute("aria-pressed") === "true", "active dictation aria-pressed must be true");
  await act(async () => {
    activeButton.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 2000));
    activeButton.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 100 }, 2050));
  });
  assertEq(counts.stops, 1, "tapping active dictation button must stop dictation");
  assertEq(counts.sends, 0, "stopping dictation must not accidentally trigger send");
});

test("dictation hold finishes and sends on release, drag-up locks, and drag-left cancels", async () => {
  const counts = { starts: 0, stops: 0, finishes: 0, sends: 0, cancels: 0 };
  const dictation = dictationHandle({
    start: async () => { counts.starts++; },
    stop: async () => { counts.stops++; },
    finishThen: (after) => { counts.finishes++; after(); },
    cancel: () => { counts.cancels++; },
  });
  const { button } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation,
    onSend: () => { counts.sends++; },
  });

  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 1000));
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 100 }, 1400));
  });
  assertEq(counts.starts, 1, "hold must start dictation");
  assertEq(counts.finishes, 1, "holding >220ms must finish and send on release");
  assertEq(counts.sends, 1, "hold release must invoke onSend once finalized");
  assertEq(counts.stops, 0, "hold release uses finishThen instead of stop-only");
  assertEq(counts.cancels, 0, "hold release must not cancel");

  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 2000));
    button.dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 30 }, 2150));
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 30 }, 2500));
  });
  assertEq(counts.starts, 2, "drag-up must start dictation");
  assertEq(counts.finishes, 1, "dragging up must lock hands-free without sending");
  assertEq(counts.sends, 1, "dragging up must not send");
  assertEq(counts.cancels, 0, "dragging up must not cancel");

  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 3000));
    button.dispatchEvent(pointerEvent("pointermove", { clientX: 50, clientY: 100 }, 3150));
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 50, clientY: 100 }, 3200));
  });
  assertEq(counts.starts, 3, "drag-left must start dictation");
  assertEq(counts.finishes, 1, "dragging left must not finish/send");
  assertEq(counts.sends, 1, "dragging left must not send");
  assertEq(counts.cancels, 1, "dragging left must cancel dictation");
});

test("space-hold arming and ignition pop classes apply on the round mic button", async () => {
  const { button: armingBtn } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation: dictationHandle(),
    spaceArming: true,
  });
  assert(armingBtn.classList.contains("ct-voice-space-arming"), "arming class missing");
  assert(armingBtn.dataset.spaceArming === "true", "arming data attribute missing");

  const { button: popBtn } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation: dictationHandle({ phase: "listening", active: () => true }),
    spacePop: true,
  });
  assert(popBtn.classList.contains("ct-voice-space-pop"), "ignition pop class missing");
  assert(popBtn.dataset.spacePop === "true", "ignition pop data attribute missing");
});

test("active dictation hides Try Live Transcript bubble while drag-up promotes to Live Transcript", async () => {
  let opened = 0;
  const { root } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation: dictationHandle({ phase: "listening", active: () => true }),
    onOpenLiveTranscript: () => { opened++; },
  });
  const pill = document.querySelector('[data-testid="try-live-transcript-pill"]');
  assert(!pill, "Try Live Transcript bubble must not render while dictating");
  await act(async () => { root.unmount(); });

  const { button, root: dragRoot } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation: dictationHandle(),
    onOpenLiveTranscript: () => { opened++; },
  });
  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 4000));
    button.dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 30 }, 4150));
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 30 }, 4250));
  });
  assertEq(opened, 1, "dragging up on dictation mic must promote directly to Live Transcript");
  await act(async () => { dragRoot.unmount(); });
});

test("Live Transcript preference opens on short tap without starting dictation", async () => {
  vi.useFakeTimers();
  const start = vi.fn(async () => undefined);
  const open = vi.fn();
  const { button } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation: dictationHandle({ start }), onOpenLiveTranscript: open, liveTranscriptOnTap: true,
  });
  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 100 }, 1000));
    vi.advanceTimersByTime(190);
  });
  expect(start).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 100 }, 1190));
    vi.advanceTimersByTime(250);
  });
  expect(open).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
});

test("Live Transcript preference still dictates and sends on hold release, and cancels before promoting on swipe up", async () => {
  vi.useFakeTimers();
  const start = vi.fn(async () => undefined);
  const stop = vi.fn(async () => undefined);
  const onSend = vi.fn();
  const finishThen = vi.fn((after: () => void) => { after(); });
  let finishCancellation!: () => void;
  const cancel = vi.fn(() => new Promise<void>(resolve => { finishCancellation = resolve; }));
  const open = vi.fn();
  const { button, host } = await renderButton(voiceHandle({ mainIsSend: false }), {
    dictation: dictationHandle({ start, stop, finishThen, cancel }), onOpenLiveTranscript: open, onSend, liveTranscriptOnTap: true,
  });
  const atMic = { clientX: 100, clientY: 100 };
  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", atMic, 1000));
    vi.advanceTimersByTime(250);
  });
  expect(start).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-testid="composer-voice-lock-pill"]')).not.toBeNull();
  await act(async () => { button.dispatchEvent(pointerEvent("pointerup", atMic, 1250)); });
  expect(finishThen).toHaveBeenCalledOnce();
  expect(onSend).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();

  await act(async () => {
    button.dispatchEvent(pointerEvent("pointerdown", atMic, 2000));
    vi.advanceTimersByTime(250);
    button.dispatchEvent(pointerEvent("pointermove", { clientX: 100, clientY: 30 }, 2260));
    button.dispatchEvent(pointerEvent("pointerup", { clientX: 100, clientY: 30 }, 2270));
  });
  expect(start).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  await act(async () => { finishCancellation(); });
  expect(open).toHaveBeenCalledOnce();
  expect(finishThen).toHaveBeenCalledOnce();
});

test("swipe-up opens Live Transcript for mouse and touch even when pointer capture is lost mid-drag", async () => {
  for (const pointerType of ["mouse", "touch"] as const) {
    const open = vi.fn();
    const cancel = vi.fn();
    const { button, root } = await renderButton(voiceHandle({ mainIsSend: false }), {
      dictation: dictationHandle({ cancel }),
      onOpenLiveTranscript: open,
    });
    await act(async () => {
      button.dispatchEvent(pointerEvent("pointerdown", { pointerType, clientX: 100, clientY: 200 }, 5000));
      button.dispatchEvent(pointerEvent("lostpointercapture", { pointerType, clientX: 100, clientY: 185 }, 5010));
      document.body.dispatchEvent(pointerEvent("pointermove", { pointerType, clientX: 100, clientY: 120 }, 5020));
      document.body.dispatchEvent(pointerEvent("pointerup", { pointerType, clientX: 100, clientY: 120 }, 5030));
    });
    expect(open).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
  }
});
