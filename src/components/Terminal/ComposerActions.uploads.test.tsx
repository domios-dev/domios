import { AgentRuntimeBanner } from "./AgentRuntimeBanner";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ComposerActions } from "./ComposerActions";
import { ComposerToolbarContext } from "./composerToolbar";
const upload = vi.hoisted(() => vi.fn());
const voiceConfig = vi.hoisted(() => ({ persistBlob: null as null | ((blob: Blob, name: string) => Promise<string>) }));
vi.mock("./voice/audio", async (original) => ({ ...(await original<typeof import("./voice/audio")>()), storeBlob: upload }));
vi.mock("./voice/useComposerVoice", () => ({ useComposerVoice: (config: typeof voiceConfig) => { voiceConfig.persistBlob = config.persistBlob; return { isPreview: false, mainIsSend: true }; } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps a failed picker attachment local and retries it into the attachment sink", async () => {
  upload.mockReset();
  upload.mockRejectedValueOnce(new TypeError("interrupted")).mockResolvedValueOnce("/uploads/photo.png");
  const attach = vi.fn(); const error = vi.fn();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<><AgentRuntimeBanner state={null} onRetry={() => {}} /><ComposerActions onAttach={attach} onError={error} onSend={() => {}} onSendWithAttachments={() => {}} sendDisabled={false} hasText><textarea /></ComposerActions></>));
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["photo"], "photo.png", { type: "image/png" })] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(error).not.toHaveBeenCalled(); expect(attach).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')?.disabled).toBe(false);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const retry = host.querySelector<HTMLButtonElement>('[aria-label="Retry attachment photo.png"]')!;
    expect(retry).toBeTruthy();
    await act(async () => retry.click());
    expect(attach).toHaveBeenCalledExactlyOnceWith(["/uploads/photo.png"]);
    expect(host.querySelector('[aria-label="Retry attachment photo.png"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("a failed voice upload retries through the voice send handler once", async () => {
  upload.mockReset();
  upload.mockRejectedValueOnce(new TypeError("interrupted")).mockResolvedValueOnce("/uploads/voice.webm");
  const send = vi.fn(); const error = vi.fn();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<><AgentRuntimeBanner state={null} onRetry={() => {}} /><ComposerActions onAttach={() => {}} onError={error} onSend={() => {}} onSendWithAttachments={send} sendDisabled={false} hasText={false}><textarea /></ComposerActions></>));
    await act(async () => { expect(await voiceConfig.persistBlob!(new Blob(["voice"], { type: "audio/webm" }), "voice.webm")).toBe(""); });
    expect(error).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')?.disabled).toBe(false);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const retry = host.querySelector<HTMLButtonElement>('[aria-label="Retry attachment voice.webm"]')!;
    await act(async () => retry.click());
    expect(send).toHaveBeenCalledExactlyOnceWith(["/uploads/voice.webm"]);
    expect(host.querySelector('[aria-label="Retry attachment voice.webm"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});


it("phones keep the direct file picker beside the input and scheduling inside it", async () => {
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposerActions onAttach={() => {}} onError={() => {}} onSend={() => {}} onSchedule={() => {}} onSendWithAttachments={() => {}} sendDisabled={false} hasText><textarea aria-label="Message" /></ComposerActions>));
    expect(host.querySelector('button[aria-label="Attachment actions"]')).toBeNull();
    const row = host.querySelector('textarea[aria-label="Message"]')!.closest(".flex.w-full")!;
    const attach = row.querySelector<HTMLButtonElement>('button[title="Attach file"]')!;
    expect(attach).not.toBeNull();
    const picker = vi.spyOn(host.querySelector<HTMLInputElement>('input[type="file"]')!, "click");
    await act(async () => attach.click());
    expect(picker).toHaveBeenCalledTimes(1);
    expect(row.querySelector('button[aria-label="Schedule send"]')).not.toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); }
});

it("while the agent works, a typed message swaps Stop for Send; an empty composer keeps Stop", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = (hasText: boolean) => root.render(<ComposerToolbarContext.Provider value={{ onStop: () => {} }}>
    <ComposerActions onAttach={() => {}} onError={() => {}} onSend={() => {}} onSendWithAttachments={() => {}} sendDisabled={false} hasText={hasText}><textarea /></ComposerActions>
  </ComposerToolbarContext.Provider>);
  try {
    await act(async () => render(true));
    expect(host.querySelector('[data-testid="agent-stop"]')).toBeNull();
    expect(host.querySelector('[data-testid="composer-send-button"]')).not.toBeNull();
    await act(async () => render(false));
    expect(host.querySelector('[data-testid="agent-stop"]')).not.toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("the tap that sent a message never stops the agent once Stop stands in its place", async () => {
  const stop = vi.fn();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposerToolbarContext.Provider value={{ onStop: stop }}>
      <ComposerActions onAttach={() => {}} onError={() => {}} onSend={() => {}} onSendWithAttachments={() => {}} sendDisabled={false} hasText={false}><textarea /></ComposerActions>
    </ComposerToolbarContext.Provider>));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="agent-stop"]')!;
    const tapEnd = () => button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await act(async () => { tapEnd(); });
    expect(stop).not.toHaveBeenCalled();
    await act(async () => { button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); tapEnd(); });
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => { button.click(); });
    expect(stop).toHaveBeenCalledTimes(2);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("clears the file picker value synchronously before a slow or failed upload finishes", async () => {
  upload.mockReset();
  let finish!: (path: string) => void;
  upload.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposerActions onAttach={() => {}} onError={() => {}} onSend={() => {}} onSendWithAttachments={() => {}} sendDisabled={false} hasText><textarea /></ComposerActions>));
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    let currentValue = "C:\\fakepath\\IMG_1.HEIC";
    Object.defineProperty(input, "value", { configurable: true, get: () => currentValue, set: (v: string) => { currentValue = v; } });
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["photo"], "IMG_1.HEIC", { type: "image/heic" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(currentValue).toBe("");
    await act(async () => { finish("/uploads/IMG_1.HEIC"); });
  } finally { await act(async () => root.unmount()); host.remove(); }
});
