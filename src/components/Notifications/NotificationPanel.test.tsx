import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { Notification } from "../../lib/types";
import { __setInvokeForTest } from "../../lib/bridge";
import { rememberMachineIdentities } from "../../lib/useMeshMachineIdentities";
import { NotificationPanel } from "./NotificationPanel";
import { takeNeighborFocus } from "../Neighbors/neighborFocus";

let checked = 0;

function assert(condition: unknown, message: string): asserts condition {
  checked++;
  if (!condition) throw new Error(message);
}

const window = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: window, configurable: true });
Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "SVGElement", { value: window.SVGElement, configurable: true });
Object.defineProperty(globalThis, "Node", { value: window.Node, configurable: true });
Object.defineProperty(globalThis, "PointerEvent", { value: window.PointerEvent, configurable: true });
Object.defineProperty(globalThis, "CustomEvent", { value: window.CustomEvent, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const asked: Notification = {
  id: "notice-1",
  tab_id: "tab-tab-1",
  workspace_id: "workspace-1",
  title: "Which branch?",
  body: "Rebase keeps history linear.",
  severity: "Warning",
  timestamp: Date.now(),
  read: false,
  actions: [
    { label: "Rebase", type: "answer" },
    { label: "Merge", type: "answer" },
  ],
  answer: { asked_from_tab: "tab-tab-1", answered: null, delivered: false },
};

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);

const answered: Array<[string, string]> = [];
const invoked: Array<{ command: string; args: unknown }> = [];

async function render(notification: Notification) {
  await act(async () => {
    root.render(
      <NotificationPanel
        notifications={[notification]}
        onMarkRead={() => {}}
        onMarkAllRead={() => {}}
        onDelete={() => {}}
        onClearAll={() => {}}
        onJumpToTab={() => {}}
        onAnswer={(id, label) => answered.push([id, label])}
        onClose={() => {}}
      />,
    );
  });
  return host.querySelector('[data-testid="notification-panel"]') as HTMLElement;
}

function buttonLabels(panel: HTMLElement): string[] {
  return Array.from(panel.querySelectorAll("button"))
    .map((button) => button.textContent ?? "")
    .filter((label) => label === "Rebase" || label === "Merge");
}

async function run() {
  __setInvokeForTest(async (command, args) => {
    invoked.push({ command, args });
    return undefined as never;
  });

  rememberMachineIdentities({
    machine_identities: {
      "peer-a": { kind: "laptop" },
      "peer-b": { kind: "server" },
    },
    paired: [
      { instance_id: "peer-a", instance_name: "Same name" },
      { instance_id: "peer-b", instance_name: "Same name" },
    ],
  } as unknown as Parameters<typeof rememberMachineIdentities>[0]);
  const remotePanel = await render({
    ...asked,
    id: "remote-notification/peer-a/source",
    tab_id: "mesh:peer-a/main",
    workspace_id: null,
    peer_name: "Same name",
    remote_origin: { peerId: "peer-a", sourceId: "source", peerName: "Same name" },
  });
  const provenance = remotePanel.querySelector<HTMLElement>('[title="Same name, laptop"]');
  assert(
    provenance?.textContent?.includes(", laptop") && provenance.querySelector("svg"),
    "remote notification origin uses the exact installation identity even when peer names collide",
  );

  // An unanswered question renders one button per offered choice, and tapping
  // one delivers the label alone — no command name, no arguments.
  let panel = await render(asked);
  assert(buttonLabels(panel).join() === "Rebase,Merge", "each offered choice should render a button");
  const rebase = Array.from(panel.querySelectorAll("button")).find(
    (button) => button.textContent === "Rebase",
  ) as HTMLElement;
  await act(async () => rebase.click());
  assert(
    answered.length === 1 && answered[0][0] === asked.id && answered[0][1] === "Rebase",
    "tapping a choice should deliver the notification id and the chosen label",
  );
  const invokedAfterChoice = invoked.length;
  assert(
    invokedAfterChoice === 0,
    "a choice must not reach the generic action runner that can invoke commands",
  );

  const firstPromptChoice = "choice-alpha";
  const secondPromptChoice = "choice-beta";
  const promptIdentity = {
    kind: "directory_trust" as const,
    options: [
      { label: firstPromptChoice, value: "1" },
      { label: secondPromptChoice, value: "2" },
    ],
  };
  const promptNotice: Notification = {
    ...asked,
    id: "prompt-notice",
    title: "Agent needs your response",
    actions: [
      { type: "respond_prompt_option", label: firstPromptChoice, value: "1", identity: promptIdentity },
      { type: "respond_prompt_option", label: secondPromptChoice, value: "2", identity: promptIdentity },
    ],
  };
  panel = await render(promptNotice);
  const trust = Array.from(panel.querySelectorAll("button")).find(
    (button) => button.textContent === firstPromptChoice,
  ) as HTMLElement;
  assert(trust, "a prompt response option should render in the notification panel");
  await act(async () => trust.click());
  assert(
    answered[answered.length - 1]?.[0] === promptNotice.id &&
      answered[answered.length - 1]?.[1] === firstPromptChoice,
    "a prompt response option should use the notification answer route with its selected label",
  );
  assert(invoked.length === 0, "a prompt response option must not enter the generic action runner");

  // Once answered the row is a record of the decision, not a live control.
  panel = await render({
    ...asked,
    answer: { asked_from_tab: "tab-tab-1", answered: "Rebase", delivered: true },
  });
  const mark = panel.querySelector('[data-testid="notification-answered"]');
  assert(mark, "an answered question should render the chosen answer");
  assert(mark.textContent?.includes("Rebase"), "the rendered answer should name the chosen label");
  assert(
    buttonLabels(panel).length === 0,
    "an answered question should render no choice buttons at all",
  );

  const before = answered.length;
  await act(async () => {
    (panel.querySelector('[data-testid="notification-answered"]') as HTMLElement).click();
  });
  assert(answered.length === before, "the recorded answer is not a control");

  // A question answered from the bell stays recorded as answered even after the runtime resolves it.
  panel = await render({
    ...asked,
    condition: "agent_question",
    resolved: true,
    actions: [],
    answer: { asked_from_tab: "tab-tab-1", answered: "YesBell", delivered: true },
  });
  const bellAnswered = panel.querySelector('[data-testid="notification-answered"]');
  assert(bellAnswered?.textContent?.includes("YesBell"), "a question answered from the bell keeps its answer after resolution");
  assert(!panel.textContent?.includes("Resolved in tab"), "bell-answered question must not say Resolved in tab");

  // A question answered in the tab (resolved with no notification choice) says Answered, not Resolved in tab.
  panel = await render({
    ...asked,
    condition: "agent_question",
    resolved: true,
    actions: [],
    answer: { asked_from_tab: "tab-tab-1", answered: null, delivered: false },
  });
  const resolvedMark = panel.querySelector('[data-testid="notification-resolved"]');
  assert(resolvedMark?.textContent === "Answered", `resolved question in bell should say Answered, got: ${resolvedMark?.textContent}`);

  // The recorded tab is gone: the card says so instead of offering buttons that
  // would quietly do nothing.
  panel = await render({
    ...asked,
    answer: { asked_from_tab: null, answered: null, delivered: false },
  });
  assert(
    panel.querySelector('[data-testid="notification-undeliverable"]'),
    "a question whose tab is gone should render as undeliverable",
  );
  assert(
    buttonLabels(panel).length === 0,
    "an undeliverable question should offer no choice buttons",
  );

  // An answer the envelope path could not carry is not a decision the asking
  // tab has: the card says so instead of showing it as answered-and-delivered.
  panel = await render({
    ...asked,
    answer: { asked_from_tab: "tab-tab-1", answered: "Rebase", delivered: false },
  });
  const undelivered = panel.querySelector('[data-testid="notification-answer-undelivered"]');
  assert(undelivered, "an undelivered answer should render as not delivered");
  assert(
    undelivered.textContent?.includes("Rebase"),
    "the undelivered card should still name the standing answer",
  );
  assert(
    !panel.querySelector('[data-testid="notification-answered"]'),
    "an undelivered answer must not render as answered-and-delivered",
  );
  assert(
    buttonLabels(panel).length === 0,
    "a standing answer offers no choice buttons, delivered or not",
  );

  // The expand control the panel already had is reused, not replaced.
  const expand = panel.querySelector<HTMLButtonElement>(
    '[aria-label$="complete message for Which branch?"]',
  );
  assert(expand, "the existing expand control should survive");
  assert(
    panel.textContent?.includes("Rebase keeps history linear."),
    "the newest complete message should be visible on arrival",
  );
  await act(async () => expand.click());
  assert(
    !panel.textContent?.includes("Rebase keeps history linear."),
    "closing the default-open message should hide it",
  );
  await act(async () => expand.click());
  assert(
    panel.textContent?.includes("Rebase keeps history linear."),
    "reopening should still reveal the complete message",
  );

  const pendingPanel = await render({ ...asked, answer_pending: true });
  const pendingChoices = Array.from(pendingPanel.querySelectorAll<HTMLButtonElement>("button"))
    .filter((button) => ["Rebase", "Merge"].includes(button.textContent ?? ""));
  assert(pendingChoices.length === 2 && pendingChoices.every((button) => button.disabled), "every choice is disabled while delivery is pending");
  assert(pendingPanel.querySelector('[role="status"]'), "pending delivery has an accessible status");
  const failedPanel = await render({ ...asked, answer_error: "Tab unavailable" });
  assert(failedPanel.querySelector('[role="alert"] details pre')?.textContent === "Tab unavailable", "delivery errors are readable");
  assert(Array.from(failedPanel.querySelectorAll<HTMLButtonElement>("button")).filter((button) => ["Rebase", "Merge"].includes(button.textContent ?? "")).every((button) => !button.disabled), "failed delivery re-enables choices");

  const friendship = "f".repeat(64);
  const opened: string[] = [];
  const onPanel = (event: Event) => opened.push((event as CustomEvent<{ panel: string }>).detail.panel);
  window.addEventListener("codeterm:open-panel", onPanel as unknown as Parameters<typeof window.addEventListener>[1]);
  const neighborPanel = await render({ ...asked, id: "neighbor-1", answer: undefined, actions: [{ type: "url", label: "Open", value: `domios://neighbor/${friendship}` }] });
  await act(async () => (neighborPanel.querySelector('[data-testid="notification-row"]') as HTMLElement).click());
  assert(opened.includes(`neighbor:${friendship}`), "a Neighbor notification row opens the friend conversation, not the concierge tab");
  const settingsPanel = await render({ ...asked, id: "neighbor-settings", answer: undefined, actions: [{ type: "url", label: "Review", value: `domios://neighbor/${friendship}/permissions` }] });
  await act(async () => (settingsPanel.querySelector('[data-testid="notification-row"]') as HTMLElement).click());
  const focus = takeNeighborFocus();
  assert(opened.includes("neighbors") && focus?.id === friendship && focus.section === "permissions", "a settings notice opens the exact friend's permissions");
  window.removeEventListener("codeterm:open-panel", onPanel as unknown as Parameters<typeof window.removeEventListener>[1]);

  let clearedEmpty = 0;
  const renderEmpty = (loading: boolean) => act(async () => root.render(<NotificationPanel notifications={[]} loading={loading}
    onMarkRead={() => {}} onMarkAllRead={() => { clearedEmpty++; }} onDelete={() => {}}
    onClearAll={() => { clearedEmpty++; }} onJumpToTab={() => {}} onClose={() => {}} />));
  await renderEmpty(true);
  assert(host.querySelector('[data-testid="notification-skeleton"]'), "history still loading is not empty");
  assert(!host.textContent?.includes("No new events"), "unknown history cannot claim no new events");
  await renderEmpty(false);
  assert(host.textContent?.includes("No new events"), "loaded empty history shows the calm empty message");
  assert(!host.querySelector('[aria-label="Mark all read"]') && !host.querySelector('[aria-label="Clear all notifications"]'), "empty history has no inactive bulk actions");
  assert(host.querySelector('[aria-label="Close notifications"]'), "empty history remains dismissible");
  await render(asked);
  assert(host.querySelector('[aria-label="Mark all read"]'), "history actions return when a question arrives");
  assert(buttonLabels(host).join() === "Rebase,Merge", "the arriving question remains answerable");
  assert(clearedEmpty === 0, "empty transitions never clear or mark history read");

  await act(async () => root.unmount());
  __setInvokeForTest(null);
  console.log(`NotificationPanel tests: ${checked} assertions passed`);
}

void run();
