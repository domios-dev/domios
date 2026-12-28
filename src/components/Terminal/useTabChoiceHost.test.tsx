import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { envelopeRows, type MessageSegment, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider, MessageBubble, type ChoiceBlockHost } from "@codeterm/chat-ui";
import fixtures from "../../../tests/fixtures/message-envelope.json";
import { useTabChoiceHost } from "./useTabChoiceHost";

const io = vi.hoisted(() => ({ store: vi.fn(), send: vi.fn(), optimistic: vi.fn(), follow: vi.fn() }));
vi.mock("./voice/audio", () => ({ storeBlob: io.store }));
vi.mock("./chatSendStatus", () => ({ sendTrackedChatMessage: io.send }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let element: HTMLDivElement;
let choice: ChoiceBlockHost;
beforeEach(() => {
  vi.clearAllMocks();
  io.store.mockResolvedValue("/tmp/choice-quote.md");
  io.send.mockResolvedValue({ state: "written" });
  io.optimistic.mockReturnValue("optimistic-answer");
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); });

function Chat({ messages }: { messages: NormalizedChatMessage[] }) {
  const bound = useTabChoiceHost("choice-tab", { messages, addOptimistic: io.optimistic, followSentMessage: io.follow, observeChatSendStatus: () => {} });
  choice = bound.choiceHost;
  return <ChatBlockHostProvider value={{ choice }}>{messages.map(message => <MessageBubble key={message.id} message={message} />)}</ChatBlockHostProvider>;
}

it("sends the existing Reply file form and restores the exact answer from native parity segments", async () => {
  const request: NormalizedChatMessage = { id: "display-A", sourceMessageId: "source-A", type: "user", inboundKind: "tab", fromLabel: "Peer", content: "Opaque request" };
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

it("does not send if the shared quote writer fails, shows a closed-row reason and keeps the button usable", async () => {
  const request: NormalizedChatMessage = { id: "write-failure", sourceMessageId: "source-failure", type: "user", inboundKind: "tab", fromLabel: "Peer", content: 'Opaque request\n<ds-choice options=\'["Accept","Decline"]\' />' };
  io.store.mockRejectedValue(new Error("opaque storage failure"));
  await act(async () => root.render(<Chat messages={[request]} />));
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
  expect(summary().textContent).toContain("Needs your answer");
  expect(element.querySelector('[role="alert"]')?.textContent).toBe("Could not save the quote. Please try again.");
  io.store.mockResolvedValue("/tmp/choice-quote.md");
  await act(async () => summary().click());
  await act(async () => accept().click());
  expect(io.send).toHaveBeenCalledTimes(1);
});
