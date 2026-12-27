import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { formatAttachmentMarker, type NormalizedChatMessage, type QuotePreview } from "@codeterm/chat-core";
import { MessageBubble } from "./MessageBubble";
import { ChatBlockHostProvider } from "./blocks/ChatBlockHost";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function render(content: string, onJumpToMessage?: (id: string) => void, quotePreview?: (reference: string) => QuotePreview | undefined) {
  const message: NormalizedChatMessage = { id: "u9", type: "user", content };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<ChatBlockHostProvider value={{ quotePreview }}><MessageBubble message={message} onJumpToMessage={onJumpToMessage} /></ChatBlockHostProvider>));
  return host;
}

const REPLY = formatAttachmentMarker("/tmp/ct/quote-codex.md", "quote", "Codex · 14:05", { ref: "a1", excerpt: "The build is green now." });

it("renders the reply at the top of the bubble and jumps to the quoted message once", async () => {
  const jump = vi.fn();
  const view = await render(`${REPLY}\nwhy did it fail before?`, jump);
  const block = view.querySelector<HTMLElement>('[data-testid="reply-quote"]');
  expect(block?.getAttribute("aria-label")).toBe("In reply to Codex · 14:05");
  expect(block?.textContent).toContain("The build is green now.");
  expect(view.textContent).toContain("why did it fail before?");
  expect(view.textContent).not.toContain("<domios");
  expect(view.querySelector('[data-testid="attachment-capsule"]')).toBeNull();
  await act(async () => block?.querySelector("button")?.click());
  expect(jump).toHaveBeenCalledTimes(1);
  expect(jump).toHaveBeenCalledWith("a1");
});

it("shows the reply without a jump control when nothing can scroll", async () => {
  const view = await render(REPLY);
  expect(view.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
  expect(view.querySelector('[data-testid="reply-quote"] button')).toBeNull();
});

it("shows a referenced tool's readable preview without changing its reference or marker text", async () => {
  const marker = formatAttachmentMarker("/tmp/q.md", "quote", "agent_activity", { ref: "agent-row", excerpt: 'agent_activity: Agents {"opaque":1}' });
  const jump = vi.fn();
  const view = await render(marker, jump, reference => reference === "agent-row" ? { label: "Agents' work", excerpt: "Check the build\nReport findings", translateLabel: true } : undefined);
  const block = view.querySelector<HTMLElement>('[data-testid="reply-quote"]');
  expect(block?.getAttribute("aria-label")).toBe("In reply to Agents' work");
  expect(block?.textContent).toContain("Check the build");
  expect(block?.textContent).not.toMatch(/agent_activity|opaque|Report findings/);
  await act(async () => block?.querySelector("button")?.click());
  expect(jump).toHaveBeenCalledWith("agent-row");
});

it("keeps a readable stored quote when its referenced source is unavailable", async () => {
  const view = await render(REPLY, undefined, () => undefined);
  const quote = view.querySelector('[data-testid="reply-quote"]');
  expect(quote?.getAttribute("aria-label")).toBe("In reply to Codex · 14:05");
  expect(quote?.textContent).toContain("The build is green now.");
});

it.each(["[QA] · 14:05", "[Проверка]", "[draft]/src/app.ts"])("keeps the ordinary stored name %s", async label => {
  const marker = formatAttachmentMarker("/tmp/q.md", "quote", label, { ref: "missing", excerpt: "[draft]/src/app.ts\nNext line" });
  const view = await render(marker, undefined, () => undefined);
  const quote = view.querySelector('[data-testid="reply-quote"]');
  expect(quote?.getAttribute("aria-label")).toBe(`In reply to ${label}`);
  expect(quote?.textContent).toContain("[draft]/src/app.ts");
});

it("uses a generic stored title only for technical labels and suppresses raw JSON", async () => {
  const marker = formatAttachmentMarker("/tmp/q.md", "quote", "agent_activity · 14:05", { ref: "missing", excerpt: 'agent_activity: Agents {"opaque":1}' });
  const view = await render(marker, undefined, () => undefined);
  const quote = view.querySelector('[data-testid="reply-quote"]');
  expect(quote?.getAttribute("aria-label")).toBe("In reply to Quote");
  expect(quote?.textContent).not.toMatch(/agent_activity|opaque/);
});

it("keeps a multiple-message title when its first jump target has a different preview", async () => {
  const marker = formatAttachmentMarker("/tmp/q.md", "quote", "3 messages", { ref: "first", excerpt: "First readable line" });
  const jump = vi.fn();
  const view = await render(marker, jump, () => ({ label: "Command", excerpt: "command body", translateLabel: true }));
  const quote = view.querySelector('[data-testid="reply-quote"]');
  expect(quote?.getAttribute("aria-label")).toBe("In reply to 3 messages");
  expect(quote?.textContent).toContain("First readable line");
  expect(quote?.textContent).not.toContain("command body");
  await act(async () => quote?.querySelector("button")?.click());
  expect(jump).toHaveBeenCalledWith("first");
});
