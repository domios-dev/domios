import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { formatAttachmentMarker, reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { framePrefix } from "../../../src/lib/chatPrefixes";
import { MessageBubble } from "./MessageBubble";
import { ChatBlockHostProvider } from "./blocks/ChatBlockHost";
import { choiceRepliesByMessage, choiceReplyText, createChoiceBlockHost } from "../../../src/lib/chatBlocks/choiceBlockHost";
import { createValueFeed } from "../../../src/lib/chatBlocks/valueFeed";

const windowInstance = new Window({ url: "http://localhost/chat-ui-expansion-tests" });
const testWindow = windowInstance as unknown as Window & typeof globalThis;

(globalThis as { window: Window & typeof globalThis }).window = testWindow;
(globalThis as { document: Document }).document = testWindow.document;
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: testWindow.navigator,
});
(globalThis as { HTMLElement: typeof HTMLElement }).HTMLElement = testWindow.HTMLElement;
(globalThis as { HTMLButtonElement: typeof HTMLButtonElement }).HTMLButtonElement = testWindow.HTMLButtonElement;
(globalThis as { Node: typeof Node }).Node = testWindow.Node;
(globalThis as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function command(id: string, detail: string): NormalizedChatMessage {
  return {
    id,
    type: "tool_call",
    content: "",
    toolId: `${id}-tool`,
    toolKind: "command",
    toolSummary: detail,
    toolDetail: detail,
  };
}

async function run() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const messages = [
    command("expanded-send", "codeterm send --tab worker-1 \"Please review the change\""),
    command("collapsed-tab-list", "codeterm tab list --workspace codeterm"),
    {...command("collapsed-group", "echo opaque-first; echo opaque-second"),toolStatus:"completed" as const,toolResult:"opaque-group-result"},
    {...command("collapsed-generic", "opaque-generic-detail"),toolKind:"generic" as const,toolStatus:"failed" as const,toolResult:"opaque-failure-result"},
  ];
  const completedRead = command("collapsed-read", "src/coordination.ts");
  const completedCommand = command("collapsed-command", "git status --short");
  const completedEdit = command("expanded-edit", "edit src/coordination.ts");
  const tabPrefix = framePrefix({ from: "tab", label: "Auditor", tab: "tab-dom-12", model: "model-dom-4" }, "/agent-pad/pointer/opaque-dom-tab-12.md");
  assert(tabPrefix?.origin.kind === "tab", "parser supplies the Tab origin used by the DOM fixture");
  const reportPrefix = framePrefix({ from: "report", label: "Worker", tab: "tab-report-dom-13", model: "model-report-dom-5" }, "/agent-pad/pointer/opaque-dom-report-13.md");
  assert(reportPrefix?.origin.kind === "tab" && reportPrefix.origin.report, "parser supplies the report origin used by the DOM fixture");
  const systemPrefix = framePrefix({ from: "system", context: "sYsTeM" }, "/agent-pad/pointer/opaque-dom-system-14.md");
  assert(systemPrefix?.origin.kind === "system", "parser supplies the System origin used by the DOM fixture");
  const handoffFragments = ["opaque-instruction-71", "opaque-context-72", "opaque-history-73"];
  const handoff = framePrefix({ from: "system", context: "provider-handoff" }, handoffFragments.join("\n\n"));
  assert(handoff?.origin.kind === "system", "the complete handoff has a system origin");
  const tabPointerMessage: NormalizedChatMessage = {
    id: "parsed-tab-pointer-message",
    type: "user",
    content: tabPrefix.body,
    inboundKind: "tab",
  };
  const reportPointerMessage: NormalizedChatMessage = {
    id: "parsed-report-pointer-message",
    type: "user",
    content: reportPrefix.body,
    inboundKind: "report",
  };
  const systemPointerMessage: NormalizedChatMessage = {
    id: "parsed-system-pointer-message",
    type: "user",
    content: systemPrefix.body,
    inboundKind: "system",
  };
  const unmarkedPointerMessage: NormalizedChatMessage = {
    id: "unmarked-pointer-message",
    type: "user",
    content: "/agent-pad/pointer/opaque-unmarked-dom-15.md",
  };
  const systemEvent: NormalizedChatMessage = {
    id: "collapsed-system-event",
    type: "user",
    content: "Internal lifecycle detail",
    inboundKind: "system",
  };
  const ordinaryUser: NormalizedChatMessage = {
    id: "ordinary-user-view",
    type: "user",
    content: "## User formatted\n\n- item",
  };
  const ordinaryAssistant: NormalizedChatMessage = {
    id: "ordinary-assistant-view",
    type: "assistant",
    content: "## Assistant formatted\n\n- item",
  };

  await act(async () => {
    root.render(
      <ChatBlockHostProvider value={{ renderMenu: ({ items }) => <>{items.map(item => <button key={item.label} onClick={item.onSelect}>{item.label}</button>)}</> }}><div>
        {reduceToolEvents(messages).map((item) => {
          const message = item.kind === "message" ? item.message : item.event.message;
          return <MessageBubble key={message.id} message={message} item={item.kind === "tool" ? item : undefined} />;
        })}
        <MessageBubble
          message={completedRead}
          item={{ kind: "tool", event: { id: completedRead.id, phase: "result", status: "success", kind: "read", summary: "src/coordination.ts", result: "private inspection output", message: completedRead } }}
        />
        <MessageBubble
          message={completedCommand}
          item={{ kind: "tool", event: { id: completedCommand.id, phase: "result", status: "success", kind: "command", summary: "git status --short", detail: "git status --short", result: "clean", message: completedCommand } }}
        />
        <MessageBubble
          message={completedEdit}
          item={{ kind: "tool", event: { id: completedEdit.id, phase: "result", status: "success", kind: "edit", summary: "src/coordination.ts", edits: [{ path: "src/coordination.ts", old: "old", new: "new" }], message: completedEdit } }}
        />
        <MessageBubble message={tabPointerMessage} origin={tabPrefix.origin} />
        <MessageBubble message={reportPointerMessage} origin={reportPrefix.origin} />
        <MessageBubble message={systemPointerMessage} origin={systemPrefix.origin} />
        <MessageBubble message={unmarkedPointerMessage} />
        <MessageBubble message={systemEvent} origin={{ kind: "system", context: "lifecycle" }} />
        <section aria-label="handoff fixture"><MessageBubble
          message={{ id: "handoff-71", type: "user", content: handoff.body, inboundKind: "system" }}
          origin={handoff.origin}
        /></section>
        <MessageBubble message={ordinaryUser} />
        <MessageBubble message={ordinaryAssistant} />
      </div></ChatBlockHostProvider>,
    );
  });

  const handoffRegion = host.querySelector('[aria-label="handoff fixture"]');
  const handoffDetails = handoffRegion?.querySelector("details");
  assert(handoffDetails && !handoffDetails.open, "handoff starts with Details collapsed");
  assert(handoffRegion?.querySelector('[role="separator"]')?.getAttribute("aria-label") === "Continued on another provider", "unlabelled handoffs use a human-readable divider");
  const handoffToggle = handoffDetails.querySelector("summary");
  assert(handoffToggle?.textContent === "Details", "handoff shows a Details action");
  await act(async () => handoffToggle.click());
  assert(handoffDetails.open, "handoff details equal an open native disclosure");
  for (const fragment of handoffFragments) assert(handoffDetails.querySelector("pre")?.textContent?.includes(fragment), "all original fragments are readable in Details");

  const cards = Array.from(host.querySelectorAll<HTMLElement>('[data-testid="chat-tool-call"], [data-testid="chat-sent-to-card"]'));
  const send = host.querySelector<HTMLElement>('[data-testid="chat-sent-to-card"]');
  const list = host.querySelector<HTMLElement>('[data-tool-id="collapsed-tab-list"]');
  const read = cards.find((card) => card.textContent?.includes("Read") && card.textContent.includes("coordination.ts"));
  const completedCommandCard = host.querySelector<HTMLElement>('[data-tool-id="collapsed-command"]');
  const edit = cards.find((card) => card.querySelector('[data-testid="toolcard-edit-summary"]'));
  const sendToggle = send?.querySelector<HTMLElement>('summary[aria-expanded="false"]');
  assert(sendToggle, "outbound agent correspondence arrives collapsed");
  assert(!send?.querySelector('[data-testid="chat-sent-message"]'), "outbound body waits for explicit opening");
  await act(async () => sendToggle.click());
  assert(send?.querySelector('[data-testid="chat-sent-message"]'), "outbound message body is reachable after opening");
  assert(send?.textContent?.includes("Please review the change"), "short outbound message body is visible in the Sent-to card");
  assert(!send?.querySelector('[data-testid="chat-sent-expand"]'), "short outbound message body needs no expand control");
  assert(!send?.querySelector('[data-testid="raw-command-disclosure"]')?.hasAttribute("open"), "outbound raw command starts collapsed in technical details");
  assert(list?.querySelector('button[aria-expanded="false"]') && list.querySelector('[role="region"][hidden]'), "ordinary operational command should start collapsed with its body hidden");
  assert(read?.querySelector('[aria-label="Expand tool details"]'), "completed read-only inspection should start collapsed");
  assert(!read?.textContent?.includes("private inspection output"), "collapsed read-only inspection should hide output");
  assert(completedCommandCard?.querySelector('button[aria-expanded="false"]') && completedCommandCard.querySelector('[role="region"][hidden]'), "completed shell command should start collapsed with its body hidden");
  const editToggle = edit?.querySelector<HTMLButtonElement>('button[aria-expanded]');
  assert(editToggle?.getAttribute("aria-expanded") === "false", "historical code edit starts collapsed");
  await act(async () => editToggle.click());
  assert(editToggle.getAttribute("aria-expanded") === "true", "historical code edit reveals its details on demand");
  const group = host.querySelector('[data-testid="chat-command-group"]');
  const groupToggle = group?.querySelector<HTMLButtonElement>('button[aria-expanded]');
  assert(groupToggle?.getAttribute("aria-expanded") === "false", "historical command group starts collapsed");
  assert(!group?.textContent?.includes("opaque-group-result"), "historical command group output stays behind disclosure");
  await act(async () => groupToggle.click());
  assert(!group?.textContent?.includes("opaque-group-result"), "expanding steps does not open command output");
  const groupDetails = [...(group?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(button => button.textContent === "Details");
  assert(groupDetails, "group output is reachable from Details");
  await act(async () => groupDetails.click());
  assert(group?.textContent?.includes("opaque-group-result"), "historical command group reveals supplied output");
  await act(async () => groupToggle.click());
  const generic = cards.find(card => card.getAttribute("data-tool-status") === "error");
  const genericToggle = generic?.querySelector<HTMLButtonElement>('button[aria-expanded]');
  assert(genericToggle?.getAttribute("aria-expanded") === "false", "historical failed operation starts collapsed with its error status");
  assert(!generic?.textContent?.includes("opaque-failure-result"), "failure output stays behind disclosure");
  await act(async () => genericToggle.click());
  assert(generic?.textContent?.includes("opaque-failure-result"), "failed operation reveals supplied failure details");
  await act(async () => genericToggle.click());
  const tabPointer = host.querySelector<HTMLElement>('[data-testid="chat-inbound-message"]');
  const tabToggle = tabPointer?.querySelector<HTMLButtonElement>('summary[aria-expanded]');
  assert(tabPointer?.textContent?.includes("Auditor"), "parsed Tab sender appears in the inbound header");
  assert(tabToggle?.getAttribute("aria-expanded") === "false", "Tab correspondence starts collapsed");
  await act(async () => tabToggle.click());
  assert(tabPointer.textContent?.includes("opaque-dom-tab-12.md"), "expanded Tab card displays the opaque pointer body");
  await act(async () => tabToggle?.click());
  assert(tabToggle?.getAttribute("aria-expanded") === "false", "Tab card collapses on demand");
  assert(tabPointer?.textContent?.includes("Auditor"), "collapsed Tab header keeps its supplied sender");
  await act(async () => tabToggle?.click());
  assert(tabToggle?.getAttribute("aria-expanded") === "true", "Tab card expands on demand");
  assert(tabPointer?.textContent?.includes("opaque-dom-tab-12.md"), "expanded Tab body keeps its opaque pointer");
  const reportPointer = host.querySelector<HTMLElement>('[data-testid="chat-inbound-report"]');
  const reportToggle = reportPointer?.querySelector<HTMLButtonElement>('summary[aria-expanded]');
  assert(reportPointer?.textContent?.includes("Worker"), "parsed report sender appears in the report header");
  assert(reportToggle?.getAttribute("aria-expanded") === "false", "report correspondence starts collapsed");
  await act(async () => reportToggle.click());
  assert(reportPointer.textContent?.includes("opaque-dom-report-13.md"), "expanded report displays the opaque pointer body");
  await act(async () => reportToggle?.click());
  assert(reportToggle?.getAttribute("aria-expanded") === "false", "report card collapses on demand");
  assert(reportPointer?.textContent?.includes("Worker"), "collapsed report header keeps its supplied sender");
  await act(async () => reportToggle?.click());
  assert(reportToggle?.getAttribute("aria-expanded") === "true", "report card expands on demand");
  assert(reportPointer?.textContent?.includes("opaque-dom-report-13.md"), "expanded report body keeps its opaque pointer");
  await act(async () => {
    tabToggle?.click();
    reportToggle?.click();
  });
  assert(!tabPointer?.querySelector('[data-testid="raw-command-disclosure"]'), "collapsed Tab card hides its detail disclosure");
  assert(!reportPointer?.querySelector('[data-testid="raw-command-disclosure"]'), "collapsed report card hides its detail disclosure");
  const systemPointer = host.querySelector<HTMLElement>('[data-testid="chat-system-event"]');
  const systemPointerToggle = systemPointer?.querySelector<HTMLButtonElement>("button");
  assert(systemPointer?.parentElement?.getAttribute("role") === "status", "parsed System remains a status message");
  assert(systemPointerToggle?.textContent === "System", "duplicate System context is omitted from the event title");
  assert(systemPointerToggle?.getAttribute("aria-expanded") === "false", "System disclosure remains collapsed initially");
  assert(!systemPointer?.textContent?.includes("opaque-dom-system-14.md"), "collapsed System event hides its opaque pointer body");
  await act(async () => systemPointerToggle?.click());
  assert(systemPointerToggle?.getAttribute("aria-expanded") === "true", "System disclosure expands on demand");
  assert(systemPointer?.textContent?.includes("opaque-dom-system-14.md"), "expanded System event shows its opaque pointer body");
  assert(host.querySelectorAll('[data-testid="chat-inbound-message"]').length === 1, "unmarked pointer does not acquire a supplied-sender card");
  assert(host.textContent?.includes("opaque-unmarked-dom-15.md"), "unmarked pointer remains ordinary message content");
  assert(!systemPointer?.querySelector('[data-testid="inbound-show-tab"]'), "System event has no agent focus action");
  const system = Array.from(host.querySelectorAll<HTMLElement>('[data-testid="chat-system-event"]'))
    .find((event) => event.querySelector("button")?.textContent === "System · lifecycle");
  const systemToggle = system?.querySelector<HTMLButtonElement>("button");
  assert(systemToggle?.textContent === "System · lifecycle", "distinct System context remains visible");
  assert(systemToggle?.getAttribute("aria-expanded") === "false", "system event should start collapsed");
  assert(!system?.textContent?.includes("Internal lifecycle detail"), "collapsed system event should hide its body");
  await act(async () => systemToggle?.click());
  assert(system?.textContent?.includes("Internal lifecycle detail"), "system event should expand on demand");
  const editDetailsId = edit?.querySelector("button")?.getAttribute("aria-controls");
  const editDetails = editDetailsId ? edit?.querySelector<HTMLElement>(`#${editDetailsId}`) : null;
  assert(editDetails, "expanded code output is available from its disclosure");
  assert(!send?.querySelector('[data-testid="raw-command-disclosure"]'), "send technical details are available only from its menu");
  const commandDisclosure = completedCommandCard?.querySelector<HTMLButtonElement>('[aria-label="Show full command"]');
  await act(async () => commandDisclosure?.click());
  const commandView = completedCommandCard;
  assert(commandView && !commandView.querySelector('[data-testid="message-raw-content"]'), "raw invocation starts hidden behind the menu");
  assert(commandView.textContent?.includes("clean"), "command output remains visible");
  const commandRaw = Array.from(commandView?.querySelectorAll("button") ?? []).find((button) => button.textContent === "Details");
  assert(commandRaw, "raw invocation is available from Details");
  await act(async () => commandRaw?.click());
  assert(commandView?.querySelector('[data-testid="message-raw-content"]')?.textContent === "git status --short", "raw command disclosure preserves the full invocation");
  assert(commandView?.textContent?.includes("clean"), "expanded raw command keeps the result visible");

  const pictureMessage: NormalizedChatMessage = { id: "picture-question", type: "user", inboundKind: "tab", content: "Can you inspect this?\n![opaque](file:///opaque.png)" };
  const renderPicture = (withNewMessage = false) => <><MessageBubble key="picture" message={pictureMessage} origin={tabPrefix.origin} />{withNewMessage && <MessageBubble key="later" message={{ id: "later", type: "assistant", content: "Opaque later response" }} />}</>;
  await act(async () => root.render(renderPicture()));
  const pictureToggle = () => host.querySelector<HTMLElement>('[data-testid="chat-inbound-message"] summary')!;
  assert(pictureToggle().getAttribute("aria-expanded") === "false", "pictures and questions arrive collapsed");
  await act(async () => pictureToggle().click());
  assert(pictureToggle().getAttribute("aria-expanded") === "true", "person can open picture correspondence");
  await act(async () => pictureToggle().click());
  await act(async () => root.render(renderPicture(true)));
  assert(pictureToggle().getAttribute("aria-expanded") === "false", "new messages do not reopen closed correspondence");
  await act(async () => pictureToggle().click());
  await act(async () => root.render(null));
  await act(async () => root.render(renderPicture(true)));
  assert(pictureToggle().getAttribute("aria-expanded") === "true", "manual expansion survives page remounts");
  await act(async () => pictureToggle().click());
  assert(pictureToggle().getAttribute("aria-expanded") === "false", "restored expansion can always be closed");
  const choiceMessage: NormalizedChatMessage = { id: "agent-choice", type: "user", inboundKind: "tab", content: 'Opaque request\n<ds-choice options=\'["Accept","Decline"]\' />' };
  const secondChoice = { ...choiceMessage, id: "second-agent-choice" };
  const requests = [choiceMessage, secondChoice];
  const writeQuote = async (request: { ref: string; label: string; excerpt: string }, answer: string) => `${formatAttachmentMarker("/tmp/quote.md", "quote", request.label, request)}\n${answer}`;
  const replies = createValueFeed<ReadonlyMap<string, string>>(new Map());
  const answer = { id: "own-answer", type: "user", content: await choiceReplyText(requests, choiceMessage.id, "Accept", writeQuote) };
  const choice = createChoiceBlockHost(replies, async (label, sourceId) => {
    replies.set(choiceRepliesByMessage([...requests, { ...answer, content: await choiceReplyText(requests, sourceId, label, writeQuote) }]));
  });
  const choiceRows = () => [...host.querySelectorAll<HTMLElement>('[data-testid="chat-inbound-message"]')];
  const needsAnswer = (row: HTMLElement) => {
    const summary = row.querySelector("summary")!;
    const description = summary.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent).join(" ") ?? "";
    const marker = row.querySelector<HTMLButtonElement>("[data-message-menu-trigger]");
    return description.includes("Needs your answer") && Boolean(marker?.getAttribute("aria-label")?.includes("Needs your answer"));
  };
  const renderChoices = (bound: typeof choice) => <ChatBlockHostProvider value={{ choice: bound }}>{requests.map(message => <MessageBubble key={message.id} message={message} origin={tabPrefix.origin} />)}</ChatBlockHostProvider>;
  await act(async () => root.render(renderChoices(choice)));
  const choiceSummary = () => host.querySelector<HTMLElement>('[data-testid="chat-inbound-message"] summary')!;
  assert(choiceSummary().getAttribute("aria-expanded") === "false", "actionable agent messages still arrive closed");
  assert(needsAnswer(choiceRows()[0]), "an unanswered choice has an accessible marker and description without opening");
  await act(async () => replies.set(choiceRepliesByMessage([...requests, { id: "unrelated", type: "user", content: "Unrelated own text" }])));
  assert(choiceRows().every(row => needsAnswer(row)), "unrelated own text leaves both incoming requests waiting");
  await act(async () => choiceSummary().click());
  const accept = host.querySelector<HTMLButtonElement>('[data-choice-option="Accept"]');
  assert(accept && !accept.disabled, "opening reaches the existing choice action");
  await act(async () => accept.click());
  await act(async () => choiceSummary().click());
  assert(choiceSummary().getAttribute("aria-expanded") === "false", "answering does not prevent closing the row");
  assert(!needsAnswer(choiceRows()[0]), "the answer clears the closed-row mark through the live binding");
  assert(needsAnswer(choiceRows()[1]), "answer A leaves B waiting");
  const restored = createValueFeed(choiceRepliesByMessage([...requests, answer]));
  const restoredChoice = createChoiceBlockHost(restored, async (label, sourceId) => {
    restored.set(choiceRepliesByMessage([...requests, answer, { id: "answer-B", type: "user", content: await choiceReplyText(requests, sourceId, label, writeQuote) }]));
  });
  await act(async () => root.render(null));
  await act(async () => root.render(renderChoices(restoredChoice)));
  assert(!needsAnswer(choiceRows()[0]) && needsAnswer(choiceRows()[1]), "reload keeps A answered and B waiting from transcript references");
  await act(async () => choiceRows()[1].querySelector<HTMLElement>("summary")!.click());
  const decline = choiceRows()[1].querySelector<HTMLButtonElement>('[data-choice-option="Decline"]');
  assert(decline && !decline.disabled, "B's own buttons remain live after reload");
  await act(async () => decline.click());
  await act(async () => choiceRows()[1].querySelector<HTMLElement>("summary")!.click());
  assert(!needsAnswer(choiceRows()[1]), "B clears only after its own action");

  const interactiveMessage: NormalizedChatMessage = { id: "agent-approval", type: "user", inboundKind: "tab", content: "Opaque approval", interactive: [{ type: "question", id: "approval-widget", toolUseId: "approval-call", prompt: "Opaque prompt", options: [{ label: "Accept", value: "accept" }], multiSelect: false }] };
  const renderInteractive = (active: boolean) => <ChatBlockHostProvider value={{ activeQuestionIds: new Set(active ? ["approval-call"] : []) }}><MessageBubble message={interactiveMessage} origin={tabPrefix.origin} /></ChatBlockHostProvider>;
  await act(async () => root.render(renderInteractive(true)));
  assert(needsAnswer(choiceRows()[0]), "native interactive actions also mark the closed row");
  await act(async () => root.render(renderInteractive(false)));
  assert(!needsAnswer(choiceRows()[0]), "resolved native actions clear the mark without opening");
  for (const content of ["An ordinary question?", '{"choices":["Accept","Decline"]}']) {
    await act(async () => root.render(<MessageBubble message={{ id: `plain-${content}`, type: "user", inboundKind: "tab", content }} origin={tabPrefix.origin} />));
    assert(!needsAnswer(choiceRows()[0]), "prose questions and JSON are not actions");
  }

  await act(async () => root.unmount());
  host.remove();
  console.log("ok - chat expansion defaults");
}

void run();
