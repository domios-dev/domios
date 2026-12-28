import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, test, vi } from "vitest";
import { ChatBlockHostProvider, MessageBubble, mergeMessageMarkers } from "@codeterm/chat-ui";
import { DsBlockScanner, type ClipMessage } from "@codeterm/chat-core";
import type { ChoiceBlockHost } from "@codeterm/chat-ui";
import { ChatDeliveryState, chatDeliveryPresentation } from "./ChatDeliveryState";
import { ChatMessageRow, type MessageRowHandlers } from "./ChatMessageRow";
import { renderChatCardMenu } from "./ChatCardMenu";
import { ZERO_WRITE_REFUSAL_CODE } from "./chatZeroWriteRefusal";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });

let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); });

function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return host;
}

test("delivery reasons retain zero-write truth, uncertainty and allowed actions", () => {
  let retried = 0, edited = 0, removed = 0;
  const handlers = { onRetry: () => { retried++; }, onEdit: () => { edited++; }, onRemove: () => { removed++; } };
  const failed = chatDeliveryPresentation({ state: "failed", error: ZERO_WRITE_REFUSAL_CODE, ...handlers })!;
  assert.equal(failed.marker.state, "failed");
  assert.equal(failed.marker.label, "Not sent.");
  assert.deepEqual(failed.actions.map(action => action.label), ["Retry", "Remove"]);
  failed.actions[0].onSelect();
  for (const error of ["remote_send_unconfirmed", "agent_turn_unanswered: opaque", "agent_kept_unread: opaque", "agent_refused_while_busy: opaque", "agent_may_have_read: opaque worked on"]) {
    const view = chatDeliveryPresentation({ state: "uncertain", error, ...handlers })!;
    assert.equal(view.marker.state, "uncertain");
    assert.match(view.marker.label, /unconfirmed.*may have reached/i);
    assert.ok(!view.actions.some(action => action.label === "Retry"));
    assert.deepEqual(view.actions.map(action => action.label), [
      error.startsWith("agent_kept_unread:") || error.startsWith("agent_may_have_read:") ? "Edit and resend (may arrive twice)" : "Edit and resend", "Remove",
    ]);
    if (error.includes(":")) assert.ok(view.marker.label.endsWith(error.split(": ")[1]));
    view.actions[0].onSelect();
    view.actions[1].onSelect();
  }
  assert.equal(retried, 1); assert.equal(edited, 5); assert.equal(removed, 5);
  assert.equal(chatDeliveryPresentation({ state: "delivered" }), null);
});

test("withdrawn unread sends retain their explicit resend and exact agent name", () => {
  let resent = 0;
  for (const [agentName, expected] of [["Claude", "Stopped before Claude read it"], ["Codex", "Stopped before Codex read it"], [undefined, "Stopped before the agent read it"], ["The agent", "Stopped before the agent read it"]]) {
    const view = chatDeliveryPresentation({ state: "failed", error: "withdrawn_unread", agentName, onRetry: () => { resent++; } })!;
    assert.equal(view.marker.label, expected);
    assert.deepEqual(view.actions.map(action => action.label), ["Resend"]);
    view.actions[0].onSelect();
  }
  assert.equal(resent, 4);
  const cli = chatDeliveryPresentation({ state: "failed", error: "chat_backend_recipient_changed_before_write", resendWithCli: true })!;
  assert.match(cli.marker.label, /agent restarted.*Resend with domios send/);
  assert.deepEqual(cli.actions, []);
});

test("failure reasons redact raw diagnostics, paths and secrets while preserving authored causes", () => {
  for (const error of ['{"ok":false,"error":{"code":"internal"}}', "Failed reading C:\\Users\\alice\\secret.png", "Missing /Users/alice/private/file.txt", "runtime_rejected_before_write: Bearer sk-ant-api03-secretvalue1234567890", "token=supersecret123", "ENOENT: no such file or directory", "TypeError: cannot read properties of undefined", "Os { code: 2, kind: NotFound }"]) {
    const view = chatDeliveryPresentation({ state: "failed", error })!;
    assert.equal(view.marker.label, "Not sent.", error);
  }
  for (const error of ["upload rejected", "runtime_rejected_before_write: missing image", "runtime_preflight_before_write: binding changed"]) {
    const view = chatDeliveryPresentation({ state: "failed", error })!;
    assert.ok(view.marker.label.includes(error.split(": ").slice(-1)[0]));
  }
  const expired = chatDeliveryPresentation({ state: "failed", error: "expired_not_delivered" })!;
  assert.equal(expired.marker.label, "Not delivered: wake deadline expired before the machine connected.");
  const remoteExpired = chatDeliveryPresentation({ state: "failed", error: "expired_not_delivered: cloud machine did not connect; nothing was written" })!;
  assert.equal(remoteExpired.marker.label, "Not sent — cloud machine did not connect; nothing was written");
});

test("waiting reasons promise Stop sends only for the existing active-turn contract", () => {
  for (const state of ["queued", "written"] as const) {
    const pendingReason = state === "queued" ? "held_active_turn" : "queued_in_turn";
    assert.equal(chatDeliveryPresentation({ state, pendingReason, queuedBehindTurn: true })?.marker.label, "Waiting for this turn to finish — Stop sends it now");
  }
  assert.equal(chatDeliveryPresentation({ state: "queued", pendingReason: "held_active_turn", systemSend: true, queuedBehindTurn: true })?.marker.label, "Queued until the current turn ends");
  assert.equal(chatDeliveryPresentation({ state: "queued", pendingReason: "sending_after_stop", queuedBehindTurn: true })?.marker.label, "Sending next after stop");
  for (const pendingReason of [undefined, "awaiting_agent_ready", "runtime_recovery", "stopped_by_person", "awaiting_model_command"]) {
    assert.equal(chatDeliveryPresentation({ state: "queued", pendingReason, queuedBehindTurn: true })?.marker.label, "Queued until the current turn ends");
  }
  assert.equal(chatDeliveryPresentation({ state: "queued", pendingReason: "provider_limit_until:123" }), null);
  const queued = chatDeliveryPresentation({ state: "queued", onEdit: () => {}, onRemove: () => {} })!;
  assert.deepEqual(queued.actions.map(action => action.label), ["Edit", "Remove"]);
});

test("standalone delivery recovery exposes its reason in the popover and returns focus on Escape", async () => {
  const host = mount();
  await act(async () => root!.render(<ChatDeliveryState state="uncertain" error="remote_send_unconfirmed" onEdit={() => {}} onRemove={() => {}} />));
  assert.equal(host.textContent, "");
  const trigger = host.querySelector("button")!;
  await act(async () => trigger.click());
  const dialog = document.querySelector('[role="dialog"][aria-label="Delivery actions"]')!;
  assert.match(dialog.textContent ?? "", /unconfirmed.*may have reached/i);
  assert.equal(document.activeElement?.textContent, "Edit and resend");
  await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true })));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, trigger);
  await act(async () => root!.render(<ChatDeliveryState state="delivered" />));
  assert.equal(host.querySelector("button"), null);
});

const clip: ClipMessage = { id: "own-message", role: "user", author: "You", source: "Opaque message" };
const handlers: MessageRowHandlers = {
  clipFor: () => clip, partsFor: () => [], selectedFor: () => false, cursorFor: () => false, joinNextFor: () => false,
  select: () => {}, rowMouseDown: () => {}, toggle: () => {}, range: () => {}, endRange: () => {}, quote: () => {}, ask: () => {},
};

function Row({ state, retry }: { state: "sending" | "uncertain" | "failed" | "delivered"; retry: () => void }) {
  const view = chatDeliveryPresentation({ state, error: state === "failed" ? ZERO_WRITE_REFUSAL_CODE : undefined, onRetry: retry, onEdit: () => {}, onRemove: () => {} });
  return <ChatBlockHostProvider value={{ renderMenu: renderChatCardMenu }}>
    <ChatMessageRow msg={{ id: clip.id, type: "user", content: clip.source }} selected={false} joinNext={false} selecting={false} cursor handlers={handlers}
      marker={view?.marker} markerActions={view?.actions} onDelete={() => {}}>
      <MessageBubble message={{ id: clip.id, type: "user", content: clip.source }} />
    </ChatMessageRow>
  </ChatBlockHostProvider>;
}

test("one persistent row marker owns recovery and ordinary actions across settlement", async () => {
  const host = mount();
  let retried = 0;
  const retry = () => { retried++; };
  await act(async () => root!.render(<Row state="sending" retry={retry} />));
  const trigger = host.querySelector<HTMLButtonElement>(".ct-msg-dot__button")!;
  const bubble = host.querySelector('[data-testid="user-bubble-row"]')!;
  for (const state of ["uncertain", "failed", "delivered"] as const) {
    await act(async () => root!.render(<Row state={state} retry={retry} />));
    assert.equal(host.querySelector(".ct-msg-dot__button"), trigger);
    assert.equal(host.querySelector('[data-testid="user-bubble-row"]'), bubble);
    assert.equal(host.querySelectorAll(".ct-msg-dot__button").length, 1);
    assert.equal(host.querySelector(".ct-delivery"), null);
    await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowDown", bubbles: true, cancelable: true })));
    const menu = document.querySelector('[role="menu"][aria-label="Message actions"]')!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    assert.ok(items.some(button => button.textContent === "Copy"));
    assert.ok(items.some(button => button.textContent === "Reply"));
    assert.equal(items.some(button => button.textContent === "Retry"), state === "failed");
    if (state === "failed") {
      assert.equal(host.querySelector('[data-testid="chat-message"]')?.getAttribute("data-marker-state"), "failed");
      await act(async () => items.find(button => button.textContent === "Retry")!.click());
    } else await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true, cancelable: true })));
  }
  assert.equal(retried, 1);
});

test("marker priority retains every real reason without inventing safe retry", () => {
  const view = mergeMessageMarkers({ state: "uncertain", label: "may have arrived" }, { state: "question", label: "answer this source" })!;
  assert.equal(view.state, "question");
  assert.equal(view.label, "may have arrived. answer this source");
  const failure = mergeMessageMarkers(view, { state: "failed", label: "choice could not be sent" })!;
  assert.equal(failure.state, "failed");
  assert.equal(failure.label, "may have arrived. answer this source. choice could not be sent");
});

const choiceText = '<ds-choice options=\'["Alpha","Beta"]\' />';
function ChoiceRow({ text, choice, streaming = false }: { text: string; choice?: ChoiceBlockHost; streaming?: boolean }) {
  const message = { id: "choice-source", type: "assistant" as const, content: text };
  return <ChatBlockHostProvider value={{ renderMenu: renderChatCardMenu, choice }}>
    <ChatMessageRow msg={message} selected={false} joinNext={false} selecting={false} cursor handlers={handlers}>
      <MessageBubble message={message} streaming={streaming} />
    </ChatMessageRow>
  </ChatBlockHostProvider>;
}

test("streamed choice markers reuse incremental parsing without rescanning the answer", async () => {
  const host = mount();
  const state = { reply: null };
  const choice: ChoiceBlockHost = { binding: { read: () => state, subscribe: () => () => {}, refresh() {} }, choose: async () => true };
  const prefix = `${"Opaque prose. ".repeat(120)}\n\n`;
  await act(async () => root!.render(<ChoiceRow text={prefix} choice={choice} streaming />));
  const append = vi.spyOn(DsBlockScanner.prototype, "append");
  const delta = `${choiceText}\n`;
  await act(async () => root!.render(<ChoiceRow text={prefix + delta} choice={choice} streaming />));
  const chunks = append.mock.calls.map(([chunk]) => chunk);
  assert.ok(chunks.includes(delta), "existing scanners must append the streamed suffix");
  assert.ok(!chunks.some(chunk => chunk.includes(prefix.trimEnd()) && chunk.includes(choiceText)), "marker facts must not reparse the whole growing answer");
  assert.match(host.querySelector(".ct-msg-dot__button")?.getAttribute("aria-label") ?? "", /Needs your answer/);
  assert.ok(host.querySelector('[data-choice-option="Alpha"]'));
});

for (const answered of [false, true]) test(`choice marker details explain ${answered ? "an answer in chat" : "an unavailable source"}`, async () => {
  const host = mount();
  const state = { reply: "A different response" };
  const choice: ChoiceBlockHost | undefined = answered ? { binding: { read: () => state, subscribe: () => () => {}, refresh() {} }, choose: async () => true } : undefined;
  await act(async () => root!.render(<ChoiceRow text={choiceText} choice={choice} />));
  const trigger = host.querySelector<HTMLButtonElement>(".ct-msg-dot__button")!;
  await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true })));
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const menu = document.querySelector('[role="menu"][aria-label="Message actions"]:not([hidden])')!;
  const reason = menu.querySelector('[role="note"]')!;
  assert.equal(reason.textContent, answered ? "You replied in the chat instead." : "These answers can be sent only from the chat they were asked in.");
  assert.equal(reason.closest(".sr-only"), null);
});
