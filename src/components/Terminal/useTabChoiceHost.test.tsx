import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { envelopeRows, formatAttachmentMarker, type MessageSegment, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider, MessageBubble, type ChoiceBlockHost } from "@codeterm/chat-ui";
import fixtures from "../../../tests/fixtures/message-envelope.json";
import { useTabChoiceHost } from "./useTabChoiceHost";
import type { ProviderAttachmentCapabilities } from "../../lib/types";

const io = vi.hoisted(() => ({ store: vi.fn(), send: vi.fn(), optimistic: vi.fn(), follow: vi.fn(), relay: vi.fn(), transfer: vi.fn() }));
vi.mock("./voice/audio", () => ({ storeBlob: io.store }));
vi.mock("./chatSendStatus", () => ({ sendTrackedChatMessage: io.send }));
vi.mock("./composerAttachmentHandoff", () => ({ composerAttachmentHandoff: {
  relayPeerId: io.relay, transfer: io.transfer, transcribeLocal: async () => "", quote: (path: string) => path,
} }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let element: HTMLDivElement;
let choice: ChoiceBlockHost;
beforeEach(() => {
  vi.clearAllMocks();
  io.store.mockResolvedValue("/tmp/choice-quote.md");
  io.send.mockResolvedValue({ state: "written" });
  io.optimistic.mockReturnValue("optimistic-answer");
  io.relay.mockReturnValue(null);
  io.transfer.mockResolvedValue({ path: "/peer/choice-quote.md", kind: "file", size: 12 });
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); });

function Chat({ messages, tabId = "choice-tab", capabilities }: { messages: NormalizedChatMessage[]; tabId?: string; capabilities?: ProviderAttachmentCapabilities }) {
  const bound = useTabChoiceHost(tabId, { messages, addOptimistic: io.optimistic, followSentMessage: io.follow, observeChatSendStatus: () => {}, replyCapabilities: capabilities });
  choice = bound.choiceHost;
  return <ChatBlockHostProvider value={{ choice }}>{messages.map(message => <MessageBubble key={message.id} message={message} />)}</ChatBlockHostProvider>;
}

it("sends the existing Reply file form and restores the exact answer from native parity segments", async () => {
  const request: NormalizedChatMessage = { id: "display-A", sourceMessageId: "source-A", type: "user", inboundKind: "tab", fromLabel: "Peer", content: "Opaque request", segments: null };
  await act(async () => root.render(<Chat messages={[request]} />));
  await act(async () => { expect(await choice.choose(request.id, "Accept")).toBe(true); });
  expect(io.store).toHaveBeenCalledTimes(1);
  expect(io.store.mock.calls[0][1]).toBe("quote-peer.md");
  expect(await (io.store.mock.calls[0][0] as Blob).text()).toBe("Peer:\n> Opaque request");
  const fixture = fixtures.find(fixture => fixture.name === "incoming choice file-backed reply")!;
  expect(io.optimistic).toHaveBeenCalledWith(fixture.raw);
  expect(io.send).toHaveBeenCalledWith("choice-tab", "optimistic-answer", fixture.raw);
  // codeterm-wire::envelope::tests::envelope_shared_fixtures parses this same raw/segments pair.
  const [native] = envelopeRows(fixture.segments as MessageSegment[]);
  const history: NormalizedChatMessage[] = [
    { ...request, id: "reload-A" },
    { ...request, id: "reload-B", sourceMessageId: "source-B" },
    { id: "native-answer", type: "user", content: native.content, segments: native.segments },
  ];
  expect(native.content.trim()).toBe("Accept");
  await act(async () => root.render(null));
  await act(async () => root.render(<Chat messages={history} />));
  expect(choice.binding.read("reload-A")?.reply).toBe("Accept");
  expect(choice.binding.read("reload-B")?.reply).toBeNull();
  expect(element.textContent).not.toContain("<domios");
  expect(element.textContent).toContain("Accept");
  io.store.mockClear(); io.send.mockClear();
  await act(async () => root.render(<Chat messages={[{ id: "own", type: "assistant", content: "Opaque own question" }]} />));
  await act(async () => { await choice.choose("own", "Decline"); });
  expect(io.store).not.toHaveBeenCalled();
  expect(io.send).toHaveBeenCalledWith("choice-tab", "optimistic-answer", "Decline");
});

it.each(["storage", "transfer"])("does not send on %s preparation failure and keeps the button usable with a closed-row reason", async failure => {
  const request: NormalizedChatMessage = { id: `${failure}-failure`, sourceMessageId: `source-${failure}-failure`, type: "user", inboundKind: "tab", fromLabel: "Peer", content: 'Opaque request\n<ds-choice options=\'["Accept","Decline"]\' />' };
  const tabId = failure === "transfer" ? "mesh:peer/choice-tab" : "choice-tab";
  if (failure === "storage") io.store.mockRejectedValue(new Error("opaque storage failure"));
  else io.transfer.mockRejectedValue(new Error("opaque transfer failure"));
  await act(async () => root.render(<Chat tabId={tabId} messages={[request]} />));
  const summary = () => element.querySelector<HTMLElement>('summary[aria-expanded]')!;
  const accept = () => element.querySelector<HTMLButtonElement>('[data-choice-option="Accept"]')!;
  expect(summary().getAttribute("aria-expanded")).toBe("false");
  await act(async () => summary().click());
  await act(async () => accept().click());
  expect(io.send).not.toHaveBeenCalled();
  expect(io.optimistic).not.toHaveBeenCalled();
  expect(io.follow).not.toHaveBeenCalled();
  expect(accept().disabled).toBe(false);
  await act(async () => summary().click());
  expect(summary().getAttribute("aria-expanded")).toBe("false");
  const described = summary().getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)?.textContent).join(" ");
  expect(described).toContain("Needs your answer");
  const marker = element.querySelector<HTMLButtonElement>("[data-message-menu-trigger]")!;
  await act(async () => marker.click());
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(failure === "storage" ? "Could not save the quote. Please try again." : "Could not send this answer. Please try again.");
  expect(document.querySelector('[role="alert"]')?.textContent).not.toContain("opaque");
  await act(async () => marker.click());
  io.store.mockResolvedValue("/tmp/choice-quote.md");
  io.transfer.mockResolvedValue({ path: "/peer/choice-quote.md", kind: "file", size: 12 });
  await act(async () => summary().click());
  await act(async () => accept().click());
  expect(io.send).toHaveBeenCalledTimes(1);
});

it("prepares the quote on the target peer, preserves its reply reference and sends once", async () => {
  const request: NormalizedChatMessage = { id: "remote-A", sourceMessageId: "source-A", type: "user", inboundKind: "tab", fromLabel: "Peer", content: "Opaque request" };
  const other = { ...request, id: "remote-B", sourceMessageId: "source-B" };
  await act(async () => root.render(<Chat tabId="mesh:peer/choice-tab" messages={[request, other]} />));
  await act(async () => { expect(await choice.choose(request.id, "Accept")).toBe(true); });
  expect(io.transfer).toHaveBeenCalledExactlyOnceWith({ ordinaryTabId: "mesh:peer/choice-tab", peerId: "peer", path: "/tmp/choice-quote.md", kind: "file" });
  const prepared = `${formatAttachmentMarker("/peer/choice-quote.md", "quote", "Peer", { ref: "source-A", excerpt: "Opaque request" })}\nAccept`;
  expect(io.send).toHaveBeenCalledExactlyOnceWith("mesh:peer/choice-tab", "optimistic-answer", prepared);
  expect(io.optimistic).toHaveBeenCalledExactlyOnceWith(prepared);
  expect(prepared).not.toContain("/tmp/choice-quote.md");
  expect(choice.binding.read(request.id)?.reply).toBe("Accept");
  expect(choice.binding.read(other.id)?.reply).toBeNull();
});

it("uses the ordinary inline Reply fallback without files or transfer for an agent that cannot read paths", async () => {
  const request: NormalizedChatMessage = { id: "inline-A", sourceMessageId: "source-A", type: "user", inboundKind: "tab", fromLabel: "Peer", content: "Opaque request" };
  const other = { ...request, id: "inline-B", sourceMessageId: "source-B" };
  await act(async () => root.render(<Chat tabId="mesh:peer/choice-tab" capabilities={{ filePaths: false, inlineText: true, imagePaths: false }} messages={[request, other]} />));
  await act(async () => { expect(await choice.choose(request.id, "Accept")).toBe(true); });
  expect(io.store).not.toHaveBeenCalled();
  expect(io.transfer).not.toHaveBeenCalled();
  expect(io.send).toHaveBeenCalledExactlyOnceWith("mesh:peer/choice-tab", "optimistic-answer", "Peer:\n> Opaque request\n\nAccept");
  expect(choice.binding.read(request.id)?.reply).toBe("Accept");
  expect(choice.binding.read(other.id)?.reply).toBeNull();
  await act(async () => root.render(<Chat tabId="mesh:peer/choice-tab" capabilities={{ filePaths: false, inlineText: true, imagePaths: false }} messages={[request, other, { id: "inline-echo", type: "user", content: "Peer:\n> Opaque request\n\nAccept" }]} />));
  expect(choice.binding.read(request.id)?.reply).toBe("Accept");
  expect(choice.binding.read(other.id)?.reply).toBeNull();
});
