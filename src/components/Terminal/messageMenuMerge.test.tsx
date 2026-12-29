import { act, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatBlockHostProvider, CompactToolRowsProvider, mergeMessageMenu, type ChatCardMenuItem } from "@codeterm/chat-ui";
import { SearchCard } from "../../../packages/chat-ui/src/toolcard/SearchCard";
import type { ToolEvent } from "@codeterm/chat-core";
import { ChatMessageRow } from "./ChatMessageRow";
import { renderChatCardMenu } from "./ChatCardMenu";
import { useChatMessageSelection } from "./useChatMessageSelection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../lib/clientTabUiMode", () => ({ getCurrentTabUiMode: () => "chat", setClientTabUiMode: vi.fn() }));

const item = (label: string, kind?: ChatCardMenuItem["kind"]): ChatCardMenuItem => ({ label, kind, onSelect: () => {} });

describe("the shared message menu model", () => {
  it("merges a card into its message once, in one order, keeping Reply first ahead of Copy and card Ask", () => {
    const message = [item("Reply", "reply"), item("Copy", "copy"), item("Select", "select"), item("Delete", "delete")];
    const cardAsk = item("Ask about this", "ask");
    const card = [item("Open full screen", "open"), item("Copy command"), item("Copy output", "copy"), cardAsk, item("Details", "details")];
    const merged = mergeMessageMenu(message, card);
    expect(merged.map((entry) => entry.label)).toEqual(["Reply", "Open full screen", "Copy", "Copy command", "Ask about this", "Details", "Select", "Delete"]);
    expect(merged.find((entry) => entry.kind === "ask")).toBe(cardAsk);
    expect(mergeMessageMenu(message, []).map((entry) => entry.label)).toEqual(["Reply", "Copy", "Select", "Delete"]);
  });
});

const event: ToolEvent = {
  id: "search", phase: "result", status: "success", kind: "search", summary: "search 10 matches in 2 files", result: "a\nb",
  message: { id: "search", type: "tool_call", content: "", toolName: "Grep", toolInput: { pattern: "/model" } },
};
const msg = { id: "search", type: "tool_call" as const, content: "", toolName: "Grep", toolInput: { pattern: "/model" } };

function Harness({ children, recovery }: { children: ReactNode; recovery?: ChatCardMenuItem }) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const selection = useChatMessageSelection({ tabId: "menus", agent: "Fermi", surfaceRef, rows: [{ msg, item: { kind: "tool", event } }] as never });
  return <CompactToolRowsProvider surfaceRef={surfaceRef}><div ref={surfaceRef} role="log">
    <ChatMessageRow msg={msg} ariaLabel="search" selected={false} joinNext={false} selecting={false} cursor handlers={selection.rowHandlers} marker={recovery ? { state: "failed", label: "Recovery needed" } : undefined} markerActions={recovery ? [recovery] : []}>{children}</ChatMessageRow>
  </div></CompactToolRowsProvider>;
}

let root: Root | undefined;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mount(phone: boolean) {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const media = matchMedia(query);
    if (query === "(pointer: coarse)") Object.defineProperty(media, "matches", { value: phone });
    return media;
  });
  const bounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { ...bounds.call(this), width: phone ? 390 : 900 };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ChatBlockHostProvider value={{ renderMenu: renderChatCardMenu, askAbout: () => {} }}>
    <Harness><SearchCard event={event} expanded={false} onToggle={() => {}} /><p data-testid="row-touch-body">Opaque body</p></Harness>
  </ChatBlockHostProvider>));
}

const labels = () => [...document.querySelectorAll('[role^="menuitem"]')].map((node) => node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "");
const cardKebab = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Actions for Search"]');
const dot = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Message actions"]');

describe("one menu per tool row", () => {
  it.each([false, true])("reaches recovery through arrow navigation with a card owner=%s", async cardOwner => {
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    const recover = vi.fn();
    await act(async () => root!.render(<ChatBlockHostProvider value={{ renderMenu: renderChatCardMenu }}>
      <Harness recovery={{ label: "Retry omitted attachments", ariaLabel: "Retry omitted attachments", onSelect: recover }}>
        {cardOwner ? <SearchCard event={event} expanded={false} onToggle={() => {}} /> : <p>Opaque body</p>}
      </Harness>
    </ChatBlockHostProvider>));
    const trigger = cardOwner ? cardKebab()! : dot()!;
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })));
    const recovery = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Retry omitted attachments"]')!;
    expect(recovery).toBeTruthy();
    const count = document.querySelectorAll('[role="menuitem"]').length;
    for (let index = 0; index < count && document.activeElement !== recovery; index++) {
      await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })));
    }
    expect(document.activeElement).toBe(recovery);
    // Native buttons dispatch a detail-zero click for keyboard activation.
    await act(async () => recovery.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })));
    expect(recover).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[role="menu"]:not([hidden])')).toBeNull();
  });

  it("desktop: the card marker is the only menu and carries the merged items", async () => {
    await mount(false);
    expect(dot()).toBeNull();
    await act(async () => cardKebab()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })));
    const items = labels();
    expect(items).toEqual(["Reply", "Open full screen", "Copy", "Ask about this", "Details", "Select"]);
    expect(new Set(items).size).toBe(items.length);
  });

  it("touch: the card marker is the only menu and carries the same merged items", async () => {
    await mount(true);
    expect(dot()).toBeNull();
    await act(async () => cardKebab()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })));
    const items = labels();
    expect(items).toEqual(["Reply", "Open full screen", "Copy", "Ask about this", "Details", "Select"]);
    expect(new Set(items).size).toBe(items.length);
  });

  it("a long press opens the card-owned menu without a suppressed compatibility click", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await mount(true);
    const body = host.querySelector<HTMLElement>('[data-testid="row-touch-body"]')!;
    await act(async () => body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 20, clientY: 20 })));
    await act(async () => vi.advanceTimersByTime(450));
    expect(dot()).toBeNull();
    expect(labels()).toEqual(["Reply", "Open full screen", "Copy", "Ask about this", "Details", "Select"]);
    await act(async () => body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 1, isPrimary: true })));
    await act(async () => body.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })));
    expect(labels()).toEqual(["Reply", "Open full screen", "Copy", "Ask about this", "Details", "Select"]);
  });
});
