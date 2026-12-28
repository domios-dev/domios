import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTranscriptState, reduceTranscript, projectTranscript, envelopeRows, formatAttachmentMarker, type MessageSegment, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider, MessageBubble, type ChoiceBlockHost } from "@codeterm/chat-ui";
import fixtures from "../../../tests/fixtures/message-envelope.json";
import { useTabChoiceHost } from "./useTabChoiceHost";
import type { ProviderAttachmentCapabilities } from "../../lib/types";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { configureDaemonFixture } from "../../test/daemonTransport.testdata";
import { addChatSend, beginChatSendRetry, ensureChatSendTabHydrated, forgetChatSendsInMemory, observeDeliveryStatus, persistLocalChatSendDismissal, readChatSends, useChatSends, __setChatSendRepositoryForTest } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import type { ChatSendStatus } from "./chatSendStatus";
import { sendTrackedChatMessage } from "./chatSendStatus";
import { resetChatRowUiState } from "../../../packages/chat-ui/src/chatRowUiState";
import * as rowUi from "../../../packages/chat-ui/src/chatRowUiState";
import * as choiceDelivery from "./choiceDeliveryState";
import { ChoiceTranscriptInputs } from "./choiceTranscriptInputs";
import { clearTranscriptWindows } from "./transcriptStore";

const io = vi.hoisted(() => ({ store: vi.fn(), send: vi.fn(), realSend: false, optimistic: vi.fn(), follow: vi.fn(), relay: vi.fn(), transfer: vi.fn() }));
vi.mock("./voice/audio", () => ({ storeBlob: io.store }));
vi.mock("./chatSendStatus", async actual => {
  const module = await actual<typeof import("./chatSendStatus")>();
  return { ...module, sendTrackedChatMessage: (...args: Parameters<typeof module.sendTrackedChatMessage>) => io.realSend ? module.sendTrackedChatMessage(...args) : io.send(...args) };
});
vi.mock("./composerAttachmentHandoff", () => ({ composerAttachmentHandoff: {
  relayPeerId: io.relay, transfer: io.transfer, transcribeLocal: async () => "", quote: (path: string) => path,
} }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let element: HTMLDivElement;
let choice: ChoiceBlockHost;
beforeEach(() => {
  vi.clearAllMocks();
  resetChatRowUiState();
  configureDaemonFixture();
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  io.realSend = false;
  io.store.mockResolvedValue("/tmp/choice-quote.md");
  io.send.mockImplementation(async (tabId: string, id: string) => ({ tab_id: tabId, send_id: id, correlationId: id, state: "written", error: null, ledger_id: "choice-fixture", sequence: 1, retained_from: 0 }));
  io.optimistic.mockReturnValue("optimistic-answer");
  io.relay.mockReturnValue(null);
  io.transfer.mockResolvedValue({ path: "/peer/choice-quote.md", kind: "file", size: 12 });
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); __setInvokeForTest(null); __setListenForTest(null); clearTranscriptWindows(); });

function Chat({ messages, tabId = "choice-tab", capabilities }: { messages: NormalizedChatMessage[]; tabId?: string; capabilities?: ProviderAttachmentCapabilities }) {
  const sends = useChatSends(tabId);
  const bound = useTabChoiceHost(tabId, { messages, sends, addOptimistic: content => {
    const id = io.optimistic(content);
    addChatSend(tabId, { id, correlationId: id, content, sentAtMs: Date.now() });
    return id;
  }, followSentMessage: io.follow, observeChatSendStatus: observeDeliveryStatus, replyCapabilities: capabilities });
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
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(failure === "storage" ? "Not sent — Could not save the quote. Please try again." : "Not sent — Could not send this answer. Please try again.");
  expect(document.querySelector('[role="alert"]')?.textContent).not.toContain("opaque");
  await act(async () => marker.click());
  await act(async () => root.render(null));
  await act(async () => root.render(<Chat tabId={tabId} messages={[request]} />));
  expect(choice.binding.read(request.id)?.error).toContain("Not sent");
  io.store.mockResolvedValue("/tmp/choice-quote.md");
  io.transfer.mockResolvedValue({ path: "/peer/choice-quote.md", kind: "file", size: 12 });
  if (summary().getAttribute("aria-expanded") === "false") await act(async () => summary().click());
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

it.each(["assistant", "incoming", "first-run"] as const)("keeps %s choices bound to real failed, retried and uncertain receipts across reload", async variant => {
  io.realSend = true;
  const tabId = `choice-settlement-${variant}`;
  await ensureChatSendTabHydrated(tabId);
  let nextState: ChatSendStatus["state"] = "failed";
  let sequence = 200;
  let sendCount = 0;
  let awaiting = false;
  const requests: string[] = [];
  let latest!: ChatSendStatus;
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command !== "chat_send_text") return [] as T;
    requests.push(String(args?.text));
    latest = {
      tab_id: tabId, send_id: `native-${requests.length}`, correlationId: String(args?.clientToken),
      state: nextState, error: nextState === "failed" ? "launch_degraded_before_write" : null,
      pending_reason: nextState === "held" ? "awaiting_agent_ready" : undefined,
      sequence: sequence++, ledger_id: "choice-live-receipts", retained_from: 0,
    };
    return latest as T;
  });
  const question = (id: string): NormalizedChatMessage => ({
    id, sourceMessageId: `source-${id}`, sourceSessionId: "choice-owned-session", type: variant === "incoming" ? "user" : "assistant",
    ...(variant === "incoming" ? { inboundKind: "tab", fromLabel: "Peer" } : {}),
    content: `Opaque question\n<ds-choice ${variant === "first-run" ? 'variant="first-run" ' : ""}options='["Status review","Hold"]' />`,
  });
  const first = question("first-question");
  const second = question("second-question");
  const third = question("third-question");
  let later = false;
  let newest = false;
  function SettlementChat() {
    const sends = useChatSends(tabId);
    const questions = newest ? [first, second, third] : later ? [first, second] : [first];
    const messages: NormalizedChatMessage[] = [...questions, ...sends.filter(send => !send.dismissed).map(send => ({
      id: send.id, correlationId: send.correlationId, type: "user" as const, content: send.content, timestamp: new Date(send.sentAtMs).toISOString(),
    }))];
    const bound = useTabChoiceHost(tabId, { messages, sends, addOptimistic: content => {
      const id = `choice-opt-${variant}-${++sendCount}`;
      addChatSend(tabId, { id, correlationId: id, content, sentAtMs: Date.now() });
      return id;
    }, followSentMessage() {}, observeChatSendStatus: observeDeliveryStatus });
    choice = bound.choiceHost;
    awaiting = bound.awaitingFirstRunChoice;
    return <ChatBlockHostProvider value={{ choice }}>{questions.map(message => <div key={message.id} data-choice-source={message.id}><MessageBubble message={message} /></div>)}</ChatBlockHostProvider>;
  }
  const scope = (id = first.id) => element.querySelector<HTMLElement>(`[data-choice-source="${id}"]`)!;
  const option = (label: string, id = first.id) => scope(id).querySelector<HTMLButtonElement>(`[data-choice-option="${label}"]`)!;
  async function open(id = first.id) {
    const summary = scope(id).querySelector<HTMLElement>('summary[aria-expanded="false"]');
    if (summary) await act(async () => summary.click());
  }
  async function reload(clearRowCache = false) {
    await act(async () => root.unmount());
    if (clearRowCache) resetChatRowUiState();
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    root = createRoot(element);
    await act(async () => root.render(<SettlementChat />));
  }
  async function assertFailed() {
    expect(choice.binding.read(first.id)?.reply).toBeNull();
    expect(choice.binding.read(first.id)?.error).toMatch(/not (?:sent|delivered)/i);
    expect(choice.binding.read(first.id)?.error).not.toContain("launch_degraded_before_write");
    expect(scope().querySelector('[role="status"][aria-label="Sent"]')).toBeNull();
    const marker = scope().querySelector<HTMLButtonElement>('[data-message-menu-trigger]')!;
    await act(async () => marker.click());
    expect(document.querySelector('[role="menu"] [role="note"]')?.textContent).toMatch(/not (?:sent|delivered)/i);
    await act(async () => marker.click());
    await open();
    expect(option("Status review").disabled).toBe(false);
    expect(option("Hold").disabled).toBe(false);
  }
  await act(async () => root.render(<SettlementChat />));
  await open();
  await act(async () => option("Status review").click());
  expect(requests).toHaveLength(1);
  expect(readChatSends(tabId)).toHaveLength(1);
  await assertFailed();
  if (variant === "first-run") expect(awaiting).toBe(true);
  await reload(true);
  await assertFailed();
  await act(async () => option("Hold").click());
  expect(requests).toHaveLength(2);
  await assertFailed();
  for (const send of [...readChatSends(tabId)]) await act(async () => persistLocalChatSendDismissal(tabId, send));
  await reload();
  expect(readChatSends(tabId)).toHaveLength(0);
  await assertFailed();

  nextState = "held";
  await act(async () => option("Status review").click());
  expect(requests).toHaveLength(3);
  expect(choice.binding.read(first.id)?.delivery).toBe("pending");
  expect(option("Hold").disabled).toBe(true);
  await reload();
  expect(choice.binding.read(first.id)?.delivery).toBe("pending");
  await act(async () => observeDeliveryStatus({ ...latest, state: "failed", error: "launch_degraded_before_write", sequence: sequence++ }));
  await assertFailed();
  expect(requests).toHaveLength(3);
  later = true;
  await act(async () => root.render(<SettlementChat />));
  await reload(true);
  await assertFailed();
  expect(choice.binding.read(second.id)?.delivery).toBe("open");
  const failed = readChatSends(tabId).find(send => !send.dismissed)!;
  let retry: ReturnType<typeof beginChatSendRetry>;
  await act(async () => { retry = beginChatSendRetry(tabId, failed.id); });
  expect(retry).toBeDefined();
  nextState = "delivered";
  await act(async () => { await sendTrackedChatMessage(tabId, retry!.correlationId!, retry!.content); });
  expect(requests).toHaveLength(4);
  expect(choice.binding.read(first.id)?.delivery).toBe("delivered");
  expect(choice.binding.read(second.id)?.reply).toBeNull();

  nextState = "submit_unconfirmed";
  await open(second.id);
  await act(async () => option("Status review", second.id).click());
  expect(requests).toHaveLength(5);
  expect(choice.binding.read(second.id)?.delivery).toBe("uncertain");
  expect(choice.binding.read(second.id)?.notice).toMatch(/may have reached/i);
  expect(scope(second.id).querySelector('[role="status"][aria-label="Sent"]')).toBeNull();
  expect(option("Hold", second.id).disabled).toBe(true);
  await act(async () => { expect(await choice.choose(second.id, "Hold")).toBe(false); });
  const uncertain = readChatSends(tabId).find(send => send.status?.state === "submit_unconfirmed")!;
  await act(async () => persistLocalChatSendDismissal(tabId, uncertain));
  newest = true;
  await reload(true);
  expect(choice.binding.read(second.id)?.delivery).toBe("uncertain");
  expect(choice.binding.read(third.id)?.delivery).toBe("open");
  await act(async () => { expect(await choice.choose(second.id, "Hold")).toBe(false); });
  expect(requests).toHaveLength(5);
  await act(async () => observeDeliveryStatus({ ...latest, state: "delivered", error: null, sequence: sequence++ }));
  expect(choice.binding.read(second.id)?.delivery).toBe("delivered");
});

it.each([
  { name: "old failed typed message before A", state: "failed", before: true, phase: "open" },
  { name: "failed typed message after A", state: "failed", before: false, phase: "failed" },
  { name: "pending typed message after A", state: "held", before: false, phase: "pending" },
  { name: "delivered typed message after A", state: "delivered", before: false, phase: "delivered" },
  { name: "uncertain typed message after A then B", state: "submit_unconfirmed", before: false, phase: "uncertain" },
] as const)("scopes $name to its preceding question after send-store reload", async ({ state, before, phase }) => {
  const tabId = "ordinary-typed-choice";
  const question = (id: string): NormalizedChatMessage => ({ id, type: "assistant", content: `Opaque question ${id}\n<ds-choice options='["${id} accept","${id} hold"]' />` });
  const earlier = question("earlier");
  const first = question("A");
  const second = question("B");
  const typed: NormalizedChatMessage = { id: "typed-answer", correlationId: "typed-answer", type: "user", content: "Opaque typed answer" };
  addChatSend(tabId, { id: typed.id, correlationId: typed.id, content: typed.content, sentAtMs: Date.now(),
    status: { tab_id: tabId, send_id: "typed-native", correlationId: typed.id, state, error: state === "failed" ? "launch_degraded_before_write" : null, ledger_id: "typed-ledger", sequence: 1, retained_from: 0 } });
  resetChatRowUiState();
  forgetChatSendsInMemory();
  await ensureChatSendTabHydrated(tabId);
  expect(readChatSends(tabId)[0].choiceReply).toBeUndefined();
  const messages = before ? [typed, earlier, first, second] : [earlier, first, typed, second];
  await act(async () => root.render(<Chat tabId={tabId} messages={messages} />));
  expect(choice.binding.read(first.id)?.delivery).toBe(phase);
  expect(choice.binding.read(first.id)?.error).toBeUndefined();
  expect(choice.binding.read(earlier.id)?.delivery).toBe("open");
  expect(choice.binding.read(second.id)?.delivery).toBe("open");
  expect(element.querySelector<HTMLButtonElement>('[data-choice-option="earlier accept"]')?.disabled).toBe(false);
  expect(element.querySelector<HTMLButtonElement>('[data-choice-option="B accept"]')?.disabled).toBe(false);
  const accept = element.querySelector<HTMLButtonElement>('[data-choice-option="A accept"]')!;
  const open = state === "failed";
  expect(accept.disabled).toBe(!open);
  if (state === "submit_unconfirmed") expect(choice.binding.read(first.id)?.notice).toMatch(/may have reached/i);
  if (state === "delivered") expect(element.querySelector('[role="status"][aria-label="Answered in chat"]')).not.toBeNull();
  expect(io.send).not.toHaveBeenCalled();
  if (open) {
    expect(choice.binding.read(first.id)?.reply).toBeNull();
    await act(async () => accept.click());
    expect(io.send).toHaveBeenCalledExactlyOnceWith(tabId, "optimistic-answer", "A accept");
  }
});

it("does no historical choice work or storage reads for a streaming tail in a 1000-row chat", async () => {
  const authority = { sourceSessionId: "long-history", sessionBindingNonce: "long-binding" };
  const history: NormalizedChatMessage[] = Array.from({ length: 999 }, (_, index) => ({
    id: `old-${index}`, type: index % 2 ? "assistant" : "user", content: `Opaque history ${index}`, timestamp: String(1700000000000 + index),
  }));
  let tail: NormalizedChatMessage = { id: "streaming-tail", type: "assistant", content: "Opaque tail", seq: 1000, timestamp: "1700000001000" };
  let transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: [...history, tail] }, 2000).state;
  let messages = projectTranscript(transcript, []).rows;
  expect(messages).toHaveLength(1000);
  const selector = new ChoiceTranscriptInputs();
  const dependencies: readonly unknown[] = [];
  selector.project(messages, transcript, dependencies);
  const sends: ReturnType<typeof readChatSends> = [];
  let firstRun = false;
  function StreamingChat() {
    const bound = useTabChoiceHost("long-choice-history", { messages, sends, addOptimistic: io.optimistic, followSentMessage: io.follow, observeChatSendStatus: observeDeliveryStatus });
    choice = bound.choiceHost;
    firstRun = bound.awaitingFirstRunChoice;
    return <div>{messages[messages.length - 1].content}</div>;
  }
  await act(async () => root.render(<StreamingChat />));
  const reset = vi.spyOn(ChoiceTranscriptInputs.prototype, "reset");
  const rebuild = vi.spyOn(choiceDelivery, "projectChoiceDelivery");
  const reads = vi.spyOn(rowUi, "readChatRowUiValue");
  try {
    async function append(delta: string) {
      tail = { ...tail, seq: tail.seq! + 1, content: tail.content + delta };
      transcript = reduceTranscript(transcript, { kind: "delta", authority, range: null, rows: [tail] }, 2000).state;
      messages = projectTranscript(transcript, []).rows;
      selector.project(messages, transcript, dependencies);
      await act(async () => root.render(<StreamingChat />));
      expect(element.textContent).toBe(tail.content);
    }
    await append(" one");
    await append(" two");
    await append(" three");
    expect(reset).not.toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    await append('\n<ds-choice variant="first-run" options=\'["Accept","Hold"]\' />');
    expect(firstRun).toBe(true);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
    transcript = reduceTranscript(transcript, { kind: "delta", authority, range: null, rows: [{ id: "typed-answer", type: "user", content: "Accept", timestamp: "1700000001001" }] }, 2000).state;
    messages = projectTranscript(transcript, []).rows;
    selector.project(messages, transcript, dependencies);
    await act(async () => root.render(<StreamingChat />));
    expect(firstRun).toBe(false);
    expect(choice.binding.read("streaming-tail")?.reply).toBe("Accept");
  } finally { reset.mockRestore(); rebuild.mockRestore(); reads.mockRestore(); }
});
