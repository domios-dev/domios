import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useComposerVoice } from "./useComposerVoice";

const recorder = vi.hoisted(() => ({
  recording: true, elapsed: 0, preview: null, livePeaks: [],
  start: async () => true, stop: async () => ["voice.webm"], stopClip: async () => [],
  stopForPreview: async () => false, commitPreview: async () => [], discardPreview: () => {},
}));
vi.mock("./useVoiceRecorder", () => ({ useVoiceRecorder: () => recorder }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Mic({ onSendWithAttachments }: { onSendWithAttachments: (paths: string[]) => void }) {
  const voice = useComposerVoice({ hasText: false, onSend: () => {}, onAttach: () => {}, onSendWithAttachments, onError: () => {} });
  return <button ref={voice.buttonRef} type="button" aria-label={voice.mainTitle} aria-pressed={voice.voicePressed}
    onPointerDown={voice.startVoice} onPointerMove={voice.moveVoice} />;
}

afterEach(() => { vi.restoreAllMocks(); });

it("holds to record and finishes on a window release, with window pointer listeners only while the press lasts", async () => {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.setPointerCapture ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
  const live = new Set<string>();
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
    if (type.startsWith("pointer")) live.add(type);
    add(type, listener, options);
  });
  vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, options) => {
    if (type.startsWith("pointer")) live.delete(type);
    remove(type, listener, options);
  });
  const sent: string[][] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Mic onSendWithAttachments={paths => sent.push(paths)} />));
    const mic = host.querySelector<HTMLButtonElement>('button[aria-label="Hold to record voice note"]')!;
    expect(mic).not.toBeNull();
    expect([...live], "an idle composer keeps no window pointer listeners").toEqual([]);

    await act(async () => { mic.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 7, clientX: 10, clientY: 10 })); });
    expect(mic.getAttribute("aria-pressed")).toBe("true");
    expect([...live].sort()).toEqual(["pointercancel", "pointermove", "pointerup"]);

    await act(async () => { window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 8, clientX: 10, clientY: 10 })); });
    expect(sent, "another pointer's release does not end the hold").toEqual([]);
    await act(async () => { window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7, clientX: 10, clientY: 10 })); });
    expect(sent).toEqual([["voice.webm"]]);
    expect(mic.getAttribute("aria-pressed")).toBe("false");
    expect([...live], "the listeners go with the press").toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
