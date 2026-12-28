// WHAT: a held CLI send renders as a System · CLI notice card.
// ORACLE: its queued state stays visible in the collapsed header; delivery removes it from the same card.
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, test } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { ChatDeliveryState, UnreadMessageNotice } from "./ChatDeliveryState";
import { ZERO_WRITE_REFUSAL_CODE } from "./chatZeroWriteRefusal";
import { ComposerStopButton } from "./ComposerStopButton";
import type { DeliveryState } from "./chatDeliveryModel";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });

afterEach(() => document.body.replaceChildren());

test("the provider-limit reason is visible for owner and report messages and disappears on release", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const until = Date.UTC(2026, 11, 28, 2, 23);
  try {
    for (const systemSend of [false, true]) {
      await act(async () => root.render(<ChatDeliveryState state="queued" pendingReason={`provider_limit_until:${until}`} systemSend={systemSend} />));
      const status = host.querySelector('[role="status"]');
      assert.ok(status?.textContent?.includes("Waiting for limit reset"));
      assert.equal(status?.getAttribute("aria-label"), status?.textContent);
      await act(async () => root.render(<ChatDeliveryState state="queued" systemSend={systemSend} />));
      assert.ok(!host.textContent?.includes("Waiting for limit reset"));
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("bubble states stay dot-only and recovery appears only on activation", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let retried = 0, removed = 0, edited = 0;
  for (const state of ["sending", "written", "queued", "uncertain", "failed", "delivered"] as const) {
    await act(async () => root.render(<ChatDeliveryState state={state} queuedBehindTurn
      onRetry={() => retried++} onRemove={() => removed++} onEdit={() => edited++} />));
    const status = host.querySelector('[role="status"]');
    if (state === "delivered") { assert.ok(!status); continue; }
    assert.ok(status?.getAttribute("aria-label"));
    assert.equal(status?.getAttribute("title"), status?.getAttribute("aria-label"));
    assert.equal(status?.textContent, "");
    assert.ok(!document.querySelector('[role="dialog"]'));
    const trigger = status?.querySelector("button");
    if (state !== "failed" && state !== "uncertain") { assert.ok(!trigger); continue; }
    assert.equal(trigger?.getAttribute("aria-label"), status?.getAttribute("aria-label"));
    await act(async () => trigger!.click());
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    assert.deepEqual(buttons.map(button => button.textContent), state === "failed" ? ["Retry", "Remove"] : ["Edit and resend", "Remove"]);
    for (let i = 0; i < buttons.length; i++) {
      if (i > 0) await act(async () => trigger!.click());
      await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')[i].click());
    }
  }
  assert.equal(retried, 1); assert.equal(edited, 1); assert.equal(removed, 2);
  await act(async () => root.unmount());
});

test("resending a message the agent still holds warns on the action itself", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const actions = async (error: string) => {
    await act(async () => root.render(<ChatDeliveryState key={error} state="uncertain" error={error} onRetry={() => {}} onEdit={() => {}} onRemove={() => {}} />));
    assert.ok(host.querySelector('[role="status"]')?.getAttribute("aria-label")?.endsWith("opaque"));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="status"] button')!.click());
    return [...document.querySelectorAll('[role="dialog"] button')].map(button => button.textContent);
  };
  const plain = await actions("agent_refused_while_busy: opaque");
  const kept = await actions("agent_kept_unread: opaque");
  assert.equal(kept.length, plain.length);
  assert.notEqual(kept[0], plain[0]);
  assert.ok(!kept.includes("Retry"));
  assert.deepEqual(await actions("agent_may_have_read: opaque"), kept);
  await act(async () => root.unmount());
});

test("failure and refusal reasons remain accessible without a bubble label", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  for (const error of ["runtime_rejected_before_write: missing image", "runtime_preflight_before_write: binding changed", "upload rejected", undefined]) {
    await act(async () => root.render(<ChatDeliveryState state="failed" error={error} onRetry={() => {}} />));
    const status = host.querySelector('[role="status"]');
    assert.ok(status?.getAttribute("aria-label")?.includes(error?.split(": ").slice(-1)[0] ?? "failure reason is unavailable"));
    assert.equal(status?.textContent, "");
    assert.equal(status?.getAttribute("title"), status?.getAttribute("aria-label"));
  }
  await act(async () => root.render(<ChatDeliveryState state="uncertain" error="agent_turn_unanswered: opaque cause"
    onRetry={() => {}} onRemove={() => {}} />));
  const unanswered = host.querySelector('[role="status"]');
  assert.match(unanswered?.getAttribute("aria-label") ?? "", /unconfirmed.*opaque cause/);
  assert.ok(!unanswered?.getAttribute("aria-label")?.includes("agent_turn_unanswered"));
  await act(async () => unanswered!.querySelector("button")!.click());
  assert.ok(![...document.querySelectorAll('[role="dialog"] button')].some(button => button.textContent === "Retry"));
  // Waiting states are a dot with the reason in its accessible name/tooltip; no words in the transcript.
  for (const state of ["sending", "written", "queued"] as const) {
    await act(async () => root.render(<ChatDeliveryState inline state={state} />));
    const status = host.querySelector('[role="status"]');
    assert.equal(status?.textContent, "");
    assert.ok(status?.getAttribute("aria-label"));
  }
  await act(async () => root.unmount());
});

const message: NormalizedChatMessage = { id: "cli-send", type: "user", content: "opaque routed body" };

test("dot recovery focuses its actions, dismisses on Escape and disappears on delivery", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ChatDeliveryState state="uncertain" onEdit={() => {}} onRemove={() => {}} />));
  const trigger = host.querySelector("button")!;
  assert.equal(trigger.tagName, "BUTTON");
  assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
  await act(async () => trigger.click());
  assert.equal(document.activeElement?.textContent, "Edit and resend");
  await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })));
  assert.ok(!document.querySelector('[role="dialog"]'));
  assert.equal(document.activeElement, trigger);
  await act(async () => trigger.click());
  await act(async () => root.render(<ChatDeliveryState state="delivered" />));
  assert.ok(!document.querySelector('[role="dialog"]'));
  await act(async () => root.unmount());
});

test("inline recovery is the same dot, its reason in the tooltip and its actions behind it", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  for (const state of ["failed", "uncertain"] as const) {
    await act(async () => root.render(<ChatDeliveryState inline state={state} onRetry={() => {}} onEdit={() => {}} onRemove={() => {}} />));
    const status = host.querySelector('[role="status"]')!;
    assert.equal(status.textContent, "");
    assert.ok(status.getAttribute("aria-label"));
    const trigger = host.querySelector<HTMLButtonElement>(".ct-delivery__trigger")!;
    await act(async () => trigger.click());
    const menu = document.querySelector('[role="dialog"][aria-label="Delivery actions"]')!;
    assert.deepEqual([...menu.querySelectorAll("button")].map(button => button.textContent), state === "failed" ? ["Retry", "Remove"] : ["Edit and resend", "Remove"]);
    await act(async () => trigger.click());
  }
  await act(async () => root.unmount());
});

test("a known runtime failure code is said in plain words", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ChatDeliveryState inline state="failed" error="chat_backend_recipient_changed_before_write" resendWithCli onRemove={() => {}} />));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"),
    "Not delivered: the agent restarted before this message reached it. Resend with domios send.");
  assert.ok(!host.textContent?.includes("chat_backend_recipient_changed_before_write"));
  await act(async () => root.unmount());
});

test("a message Stop took back unread is sent again by one click, and no other failure offers that", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let resent = 0;
  const render = (error: string, agentName?: string) => act(async () => root.render(
    <UnreadMessageNotice state="failed" error={error} agentName={agentName} onResend={() => { resent += 1; }} />,
  ));
  await render("withdrawn_unread", "Claude");
  assert.equal(host.querySelector("span")?.textContent, "Stopped before Claude read it");
  assert.equal(resent, 0);
  await act(async () => host.querySelector("button")!.click());
  assert.equal(resent, 1);
  await render("withdrawn_unread", "Codex");
  assert.equal(host.querySelector("span")?.textContent, "Stopped before Codex read it");
  await render("withdrawn_unread");
  assert.equal(host.querySelector("span")?.textContent, "Stopped before the agent read it");
  await render("withdrawn_unread", "The agent");
  assert.equal(host.querySelector("span")?.textContent, "Stopped before the agent read it");
  await act(async () => root.render(<ChatDeliveryState state="failed" error="withdrawn_unread" agentName="Claude" onRetry={() => {}} />));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Stopped before Claude read it");
  await render("launch_ended_before_write", "Claude");
  assert.equal(host.querySelector("button"), null);
  assert.equal(host.querySelector("span")?.textContent, "Not sent");
  await render("Context compaction is still in progress", "Claude");
  assert.equal(host.querySelector("span")?.textContent, "Not sent — Context compaction is still in progress");
  await render("runtime_rejected_before_write: Image exceeds size limit", "Claude");
  assert.equal(host.querySelector("span")?.textContent, "Not sent — Image exceeds size limit");
  for (const unsafe of [
    '{"ok":false,"error":{"code":"internal"}}',
    "Failed reading C:\\Users\\alice\\secret.png",
    "Missing /Users/alice/private/file.txt",
    "runtime_rejected_before_write: Bearer sk-ant-api03-secretvalue1234567890",
    "token=supersecret123",
    "ENOENT: no such file or directory",
    "TypeError: cannot read properties of undefined",
    "Os { code: 2, kind: NotFound }",
  ]) {
    await render(unsafe, "Claude");
    assert.equal(host.querySelector("span")?.textContent, "Not sent", unsafe);
  }
  await act(async () => root.unmount());
});

test("a message that may be unread says so in view and only goes back to the composer", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let resent = 0, edited = 0;
  const texts = new Set<string>();
  for (const error of ["agent_turn_unanswered: opaque", "agent_kept_unread: opaque", "agent_refused_while_busy: opaque", "agent_may_have_read: opaque worked on"]) {
    await act(async () => root.render(<UnreadMessageNotice state="uncertain" error={error} onResend={() => { resent += 1; }} onEdit={() => { edited += 1; }} />));
    texts.add(host.querySelector("span")!.textContent!);
    assert.equal(host.querySelectorAll("button").length, 1);
    await act(async () => host.querySelector("button")!.click());
  }
  assert.equal(texts.size, 4);
  assert.ok(texts.has("opaque worked on"), "the host's own reason is shown");
  assert.equal(resent, 0); assert.equal(edited, 4);
  for (const state of ["sending", "written", "queued", "delivered"] as const) {
    await act(async () => root.render(<UnreadMessageNotice state={state} error="opaque" onEdit={() => {}} />));
    assert.equal(host.textContent, "");
  }
  await act(async () => root.render(<UnreadMessageNotice state="uncertain" onEdit={() => {}} />));
  assert.equal(host.textContent, "", "a message waiting for the agent's next step is not a problem yet");
  await act(async () => root.unmount());
});

function Notice({ state }: { state: DeliveryState }) {
  return <MessageBubble message={message} origin={{ kind: "system", context: "CLI" }}
    noticeStatus={state === "delivered" ? undefined : <ChatDeliveryState inline state={state} queuedBehindTurn />} />;
}

test("a held CLI notice shows its queued state while collapsed and drops it once delivered", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Notice state="queued" />));
  const card = host.querySelector<HTMLElement>('[data-testid="chat-system-event"]');
  assert.ok(card);
  assert.equal(card.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded"), "false");
  const status = card.querySelector<HTMLElement>('[role="status"]');
  assert.equal(status?.getAttribute("aria-label"), "Queued until the current turn ends");
  assert.equal(status?.textContent, "");

  await act(async () => root.render(<Notice state="delivered" />));
  assert.equal(host.querySelectorAll('[data-testid="chat-system-event"]').length, 1);
  assert.ok(!host.querySelector('[role="status"][aria-label="Queued until the current turn ends"]'));
  await act(async () => root.unmount());
});

test("held inbound tab card shows delivery status and waiting copy until delivered, then stays quiet", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const inboundMsg: NormalizedChatMessage = {
    id: "held-inbound-1",
    type: "user",
    content: "hello from peer agent",
  };
  const waitingLine = <p role="status">Waiting. Send a message or press Restart to start the agent.</p>;
  await act(async () => root.render(
    <MessageBubble
      message={inboundMsg}
      origin={{ kind: "tab", title: "Peer", tabIdShort: "peer0001" }}
      queued
      noticeStatus={<ChatDeliveryState inline state="queued" pendingReason="stopped_by_person" systemSend />}
      noticeFooter={waitingLine}
    />,
  ));
  assert.ok(!host.querySelector('[data-testid="toolcard-status"][aria-label="success"]'), "held inbound card must not show a delivered checkmark");
  assert.ok(host.querySelector('[role="status"][data-state="queued"]'), "held inbound card must show its queued delivery status");
  assert.ok(host.textContent?.includes("Waiting. Send a message or press Restart to start the agent."), "waiting copy must be visible while collapsed");

  await act(async () => root.render(
    <MessageBubble message={inboundMsg} origin={{ kind: "tab", title: "Peer", tabIdShort: "peer0001" }} queued
      noticeStatus={<ChatDeliveryState inline state="queued" pendingReason="stopped_by_person" systemSend />} />,
  ));
  assert.ok(host.querySelector('[role="status"][data-state="queued"]'), "resuming keeps a still-held card queued");
  assert.ok(!host.textContent?.includes("Waiting. Send a message or press Restart to start the agent."), "a stale hold reason does not restore the stopped explanation");

  await act(async () => root.render(
    <MessageBubble
      message={inboundMsg}
      origin={{ kind: "tab", title: "Peer", tabIdShort: "peer0001" }}
    />,
  ));
  assert.ok(!host.querySelector('[role="status"][data-state="queued"]'), "delivery removes the queued state");
  assert.ok(!host.querySelector('[data-testid="toolcard-status"][aria-label="success"]'), "delivered inbound card keeps the quiet success look");
  assert.ok(!host.querySelector('[role="alert"], summary [role="status"]'), "delivered inbound card claims no remaining problem");
  assert.ok(!host.textContent?.includes("Waiting. Send a message or press Restart to start the agent."));

  // Coordination report parked under stopped_by_person also replaces the checkmark and shows waiting copy while collapsed.
  const coordMsg: NormalizedChatMessage = {
    id: "held-coord-1",
    type: "user",
    content: 'task: pl-1/task-1\n{"kind":"worker_ack","plan_id":"pl-1","task_id":"task-1","tab_id":"work0001","attempt_id":"att-1","state":"in_progress"}',
  };
  await act(async () => root.render(
    <MessageBubble
      message={coordMsg}
      origin={{ kind: "tab", title: "Worker", tabIdShort: "work0001", report: true }}
      queued
      noticeStatus={<ChatDeliveryState inline state="queued" pendingReason="stopped_by_person" systemSend />}
      noticeFooter={waitingLine}
    />,
  ));
  assert.ok(host.querySelector('[data-testid="chat-coordination-report"]'), "renders as a coordination report card");
  assert.ok(!host.querySelector('[data-testid="toolcard-status"][aria-label="success"]'), "parked coordination report must not show a checkmark");
  assert.ok(host.querySelector('[role="status"][data-state="queued"]'), "parked coordination report shows queued delivery status");
  assert.ok(host.textContent?.includes("Waiting. Send a message or press Restart to start the agent."), "parked coordination report shows waiting copy while collapsed");
  await act(async () => root.unmount());
});

test("waiting message copy and Stop button tooltip promise Stop sends it only for active-turn holds and queued_in_turn", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  await act(async () => root.render(<ChatDeliveryState state="queued" queuedBehindTurn pendingReason="held_active_turn" />));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Waiting for this turn to finish — Stop sends it now");

  await act(async () => root.render(<ChatDeliveryState state="queued" queuedBehindTurn pendingReason="held_active_turn" systemSend />));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Queued until the current turn ends");

  await act(async () => root.render(<ChatDeliveryState state="written" queuedBehindTurn pendingReason="queued_in_turn" />));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Waiting for this turn to finish — Stop sends it now");

  await act(async () => root.render(<ChatDeliveryState state="queued" queuedBehindTurn pendingReason="sending_after_stop" />));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Sending next after stop");

  for (const reason of [undefined, "awaiting_agent_ready", "runtime_recovery", "stopped_by_person", "awaiting_model_command"]) {
    await act(async () => root.render(<ChatDeliveryState state="queued" queuedBehindTurn pendingReason={reason} />));
    assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Queued until the current turn ends", String(reason));
  }

  await act(async () => root.render(<ComposerStopButton onStop={() => {}} queued={0} />));
  assert.equal(host.querySelector("button")?.getAttribute("title"), "Stop the agent (Esc)");

  await act(async () => root.render(<ComposerStopButton onStop={() => {}} queued={1} />));
  assert.equal(host.querySelector("button")?.getAttribute("title"), "Stop and send the queued message (Esc)");

  await act(async () => root.render(<ComposerStopButton onStop={() => {}} queued={2} />));
  assert.equal(host.querySelector("button")?.getAttribute("title"), "Stop and send 2 queued messages (Esc)");

  await act(async () => root.unmount());
});

test("expired cloud-wake send renders terminal not-delivered state with Retry and Remove", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let retried = 0;
  let removed = 0;
  const expiredError = "expired_not_delivered: cloud machine cloud-1 did not connect before the wake deadline; nothing was written";

  await act(async () => root.render(
    <MessageBubble
      message={{ id: "wake-expired", type: "user", content: "preserve my text" }}
      userFooter={<ChatDeliveryState inline state="failed" error={expiredError}
        onRetry={() => retried++} onRemove={() => removed++} />}
    />,
  ));
  assert.ok(host.textContent?.includes("preserve my text"));
  const status = host.querySelector<HTMLElement>('[role="status"]');
  assert.equal(status?.dataset.state, "failed");
  assert.equal(
    status?.getAttribute("aria-label"),
    "cloud machine cloud-1 did not connect before the wake deadline; nothing was written",
  );
  const trigger = host.querySelector<HTMLButtonElement>(".ct-delivery__trigger")!;
  await act(async () => trigger.click());
  let buttons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Delivery actions"] button')];
  assert.deepEqual(buttons.map(button => button.textContent), ["Retry", "Remove"]);
  await act(async () => buttons[0].click());
  await act(async () => trigger.click());
  buttons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Delivery actions"] button')];
  await act(async () => buttons[1].click());
  assert.equal(retried, 1);
  assert.equal(removed, 1);

  await act(async () => root.render(<ChatDeliveryState inline state="failed" error="expired_not_delivered" onRetry={() => {}} />));
  assert.equal(
    host.querySelector<HTMLElement>('[role="status"]')?.getAttribute("aria-label"),
    "Not delivered: wake deadline expired before the machine connected.",
  );
  await act(async () => root.unmount());
});

test("remote failed and uncertain bubbles show visible Not sent + Retry and Delivery unconfirmed copy at once", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let retried = 0;
  let edited = 0;

  await act(async () => root.render(
    <>
      <ChatDeliveryState state="uncertain" error="remote_send_unconfirmed" onEdit={() => { edited += 1; }} onRemove={() => {}} />
      <UnreadMessageNotice state="uncertain" error="remote_send_unconfirmed" onEdit={() => { edited += 1; }} />
    </>,
  ));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Delivery unconfirmed; may have reached the agent");
  assert.ok(host.textContent?.includes("Delivery unconfirmed; may have reached the agent"));
  assert.ok(!host.textContent?.includes("remote_send_unconfirmed"));
  const editButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Edit and resend");
  assert.ok(editButton);
  await act(async () => editButton!.click());
  assert.equal(edited, 1);

  await act(async () => root.render(
    <>
      <ChatDeliveryState state="failed" error={ZERO_WRITE_REFUSAL_CODE} onRetry={() => { retried += 1; }} onRemove={() => {}} />
      <UnreadMessageNotice state="failed" error={ZERO_WRITE_REFUSAL_CODE} onRetry={() => { retried += 1; }} />
    </>,
  ));
  assert.equal(host.querySelector('[role="status"]')?.getAttribute("aria-label"), "Not sent.");
  assert.ok(host.textContent?.includes("Not sent."));
  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry");
  assert.ok(retryButton);
  await act(async () => retryButton!.click());
  assert.equal(retried, 1);
  await act(async () => root.unmount());
});
