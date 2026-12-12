// Run: npm run test:unit -- chat_ask_card
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import type { Notification } from "../../lib/types";
import { UNLEVELLED_TONE, askAccessibleName, choiceAccessibleName, levelTone } from "../../lib/notifyLevels";
import { reducer } from "../../store/multiplexer/reducer";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ChatAskCard } from "./ChatAskCard";
import { NotificationPanel } from "./NotificationPanel";

let checked = 0;
function assert(condition: unknown, message: string): asserts condition {
  checked++;
  if (!condition) throw new Error(message);
}

const window = new Window({ url: "http://localhost/chat-ask-card" });
Object.defineProperty(globalThis, "window", { value: window, configurable: true });
Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "SVGElement", { value: window.SVGElement, configurable: true });
Object.defineProperty(globalThis, "Node", { value: window.Node, configurable: true });
Object.defineProperty(globalThis, "PointerEvent", { value: window.PointerEvent, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ASKING_TAB = "tab-orchestrator";
const FIRST_CHOICE = "Delete them";
const SECOND_CHOICE = "Keep, mark unproven";

function ask(overrides: Partial<Notification> = {}): Notification {
  return {
    id: "ask-1",
    tab_id: ASKING_TAB,
    workspace_id: "ws-1",
    title: "Delete the stale win32 baselines?",
    body: "Left in place, the next run passes against baselines nobody reviewed.",
    severity: "Warning",
    level: "action_needed",
    timestamp: 1_700_000_000_000,
    read: false,
    actions: [
      { type: "answer", label: FIRST_CHOICE },
      { type: "answer", label: SECOND_CHOICE },
    ],
    answer: { asked_from_tab: ASKING_TAB, answered: null, delivered: false },
    ...overrides,
  };
}

function emptyState(): ExtendedState {
  return {
    workspaces: [],
    tabs: {},
    teams: [],
    active_workspace_id: null,
    focused_tab_id: null,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 0,
    pendingCloses: [],
  };
}

const resolveTabName = (ref: string) => (ref === ASKING_TAB ? "Orchestrator" : undefined);

function cardStyle(html: string): string {
  const tag = html.match(/<div data-testid="chat-ask-card"[^>]*>/)?.[0] ?? "";
  return tag.match(/style="([^"]*)"/)?.[1] ?? "";
}

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);

async function renderCard(
  notification: Notification,
  onAnswer: (id: string, label: string) => void,
): Promise<HTMLElement> {
  await act(async () => {
    root.render(
      <ChatAskCard
        notification={notification}
        onAnswer={onAnswer}
        resolveTabName={resolveTabName}
      />,
    );
  });
  return host;
}

async function renderPanel(
  notification: Notification,
  onAnswer: (id: string, label: string) => void,
): Promise<HTMLElement> {
  await act(async () => {
    root.render(
      <NotificationPanel
        notifications={[notification]}
        onMarkRead={() => {}}
        onMarkAllRead={() => {}}
        onDelete={() => {}}
        onClearAll={() => {}}
        onJumpToTab={() => {}}
        onAnswer={onAnswer}
        onClose={() => {}}
      />,
    );
  });
  return host;
}

function choiceButtons(scope: HTMLElement): HTMLElement[] {
  return Array.from(scope.querySelectorAll("button")).filter((button) =>
    [FIRST_CHOICE, SECOND_CHOICE].includes(button.textContent ?? ""),
  ) as HTMLElement[];
}

async function run() {
  // The card carries the level the record declared, and the colour formula is a color-mix over that token and the surface — never a literal that would freeze one theme.
  const levels: Array<[NonNullable<Notification["level"]>, string]> = [
    ["verbose", "--ct-muted-fg"],
    ["action_needed", "--ct-yellow"],
    ["failure", "--ct-red"],
  ];
  for (const [level, token] of levels) {
    const html = renderToStaticMarkup(
      <ChatAskCard notification={ask({ level })} onAnswer={() => {}} />,
    );
    const style = cardStyle(html);
    assert(
      html.includes(`data-notification-level="${level}"`),
      `a record declaring ${level} should render as the ${level} level`,
    );
    assert(levelTone(level) === `var(${token})`, `${level} should tone from ${token}`);
    assert(
      style.includes("background:color-mix(") && style.includes(`var(${token})`),
      `${level} background should be a color-mix over ${token}, got: ${style}`,
    );
    assert(
      style.includes("border-color:color-mix(") && style.includes("transparent"),
      `${level} border should be a color-mix over its level token, got: ${style}`,
    );
    assert(
      style.includes("var(--ct-surface)"),
      `${level} background should mix over the surface token, got: ${style}`,
    );
    assert(
      !/#[0-9a-fA-F]{3,8}/.test(style),
      `${level} must not resolve a token to a literal colour, got: ${style}`,
    );
  }

  // Answering in the chat records the answer ON THE NOTIFICATION, and the panel showing that same record is answered too.
  let state: ExtendedState = { ...emptyState(), notifications: [ask()] };
  const answerThroughStore = (id: string, label: string) => {
    state = reducer(state, { type: "ANSWER_NOTIFICATION", id, answered: label, delivered: true });
  };
  const stored = () => state.notifications[0];

  let view = await renderCard(stored(), answerThroughStore);
  const offered = choiceButtons(view);
  assert(offered.length === 2, "an unanswered ask should offer one button per choice");
  await act(async () => offered[0].click());
  assert(
    stored().answer?.answered === FIRST_CHOICE,
    "the chosen label should be recorded on the notification",
  );

  view = await renderCard(stored(), answerThroughStore);
  assert(
    view.querySelector('[data-testid="chat-ask-answered"]'),
    "the chat card should read its answered state back off the notification",
  );
  assert(choiceButtons(view).length === 0, "an answered chat card should offer no choices");

  let panel = await renderPanel(stored(), answerThroughStore);
  assert(
    panel.querySelector('[data-testid="notification-answered"]'),
    "the panel card for the same notification should be answered",
  );
  assert(choiceButtons(panel).length === 0, "the answered panel card should offer no choices");

  // 3. A second answer from the other surface is a no-op: the panel offers no
  //    control at all, and the store refuses the label even when one is forced.
  answerThroughStore("ask-1", SECOND_CHOICE);
  assert(
    stored().answer?.answered === FIRST_CHOICE,
    "a second answer must not overwrite the standing one",
  );
  panel = await renderPanel(stored(), answerThroughStore);
  assert(
    panel.textContent?.includes(FIRST_CHOICE) && !panel.textContent?.includes(SECOND_CHOICE),
    "both surfaces should still show the first answer only",
  );

  const answeredAsk = stored();
  const answeredCalls: Array<[string, string]> = [];
  await act(async () => root.render(<div />));
  view = await renderCard(answeredAsk, (id, label) => {
    answeredCalls.push([id, label]);
  });
  const answeredCard = view.querySelector('[data-testid="chat-ask-card"]') as HTMLElement;
  const answeredRow = view.querySelector('[data-testid="chat-ask-answered"]');
  assert(answeredCalls.length === 0, "rendering an answered card must not send an answer");
  assert(
    view.querySelectorAll('[data-testid="chat-ask-answered"]').length === 1
      && answeredRow?.textContent?.includes(FIRST_CHOICE),
    "the confirmed answer should render once inside the card",
  );
  assert(
    !view.querySelector('[data-testid="chat-sent-to-card"]')
      && !view.querySelector('[data-testid="chat-sent-header"]')
      && !view.querySelector('[data-testid="chat-sent-message"]')
      && !view.querySelector('[data-testid="chat-sent-status"]'),
    "an answered ask must not render a duplicate sent-message bubble or unknown-result status",
  );
  assert(
    view.querySelector('[data-testid="chat-ask-body"]')?.textContent === answeredAsk.body,
    "the original question body should remain accessible after answering",
  );
  assert(
    answeredCard.getAttribute("aria-label") === answeredAsk.title,
    `an answered card should name the question title without an action-needed prefix, got: ${answeredCard.getAttribute("aria-label")}`,
  );
  assert(
    !answeredCard.textContent?.includes("Action needed"),
    "an answered card must not show an action-needed warning heading",
  );
  assert(
    answeredAsk.actions?.length === 2,
    "rendering an answered card should preserve the underlying notification choices",
  );
  const answeredHtml = renderToStaticMarkup(
    <ChatAskCard notification={answeredAsk} onAnswer={() => {}} />,
  );
  const answeredStyle = cardStyle(answeredHtml);
  assert(
    answeredStyle.includes("background:color-mix(") && answeredStyle.includes(UNLEVELLED_TONE),
    `an answered card should paint neutral from ${UNLEVELLED_TONE}, got: ${answeredStyle}`,
  );
  assert(
    !answeredStyle.includes("--ct-yellow"),
    `an answered card must not keep amber action-needed styling, got: ${answeredStyle}`,
  );
  assert(
    !/#[0-9a-fA-F]{3,8}/.test(answeredStyle),
    `an answered card must stay theme-token based, got: ${answeredStyle}`,
  );

  // 5. Accessible names are composed from the level and the label the question
  //    carries, so they move when either does.
  view = await renderCard(ask(), answerThroughStore);
  const card = view.querySelector('[data-testid="chat-ask-card"]') as HTMLElement;
  // Read the name out now: React reuses the node across the next render.
  const actionNeededName = card.getAttribute("aria-label");
  assert(
    actionNeededName === askAccessibleName("action_needed", ask().title),
    `the card name should derive from level and label, got: ${actionNeededName}`,
  );
  assert(
    choiceButtons(view)[0].getAttribute("aria-label")
      === choiceAccessibleName("action_needed", ask().title, FIRST_CHOICE),
    "a choice name should place the label inside its question",
  );
  const failing = await renderCard(ask({ level: "failure" }), answerThroughStore);
  const failingCard = failing.querySelector('[data-testid="chat-ask-card"]') as HTMLElement;
  assert(
    failingCard.getAttribute("aria-label") === askAccessibleName("failure", ask().title),
    "the same question at another level should get another name",
  );
  assert(
    failingCard.getAttribute("aria-label") !== actionNeededName,
    "an accessible name derived from the level cannot be a constant",
  );

  // 6. The level is the only axis read: a record naming one renders it however
  //    loudly or quietly its severity reads.
  const leveled = ask({ severity: "Info", level: "failure" });
  const leveledView = await renderCard(leveled, answerThroughStore);
  const leveledCard = leveledView.querySelector('[data-testid="chat-ask-card"]') as HTMLElement;
  assert(
    leveledCard.dataset.notificationLevel === "failure",
    `the declared level must be the one rendered, got: ${leveledCard.dataset.notificationLevel}`,
  );
  assert(
    leveledCard.getAttribute("aria-label") === askAccessibleName("failure", leveled.title),
    "the accessible name must derive from the declared level, not severity",
  );
  assert(
    levelTone("failure") !== levelTone("verbose"),
    "the fixture must actually distinguish the two tones for this assertion to mean anything",
  );

  const pendingView = await renderCard(ask({ answer_pending: true }), answerThroughStore);
  const pendingChoices = Array.from(pendingView.querySelectorAll<HTMLButtonElement>('[data-testid="chat-ask-choice"]'));
  assert(pendingChoices.length > 0 && pendingChoices.every((button) => button.disabled), "chat disables every pending choice");
  assert(pendingView.querySelector('[role="status"]'), "chat announces pending delivery");
  const failedView = await renderCard(ask({ answer_error: "Tab unavailable" }), answerThroughStore);
  assert(failedView.querySelector('[role="alert"] details pre')?.textContent === "Tab unavailable", "chat exposes delivery failure");
  assert(Array.from(failedView.querySelectorAll<HTMLButtonElement>('[data-testid="chat-ask-choice"]')).every((button) => !button.disabled), "chat re-enables failed choices");

  for (const [label, variant, marker] of [
    [
      "unconfirmed",
      ask({ answer: { asked_from_tab: ASKING_TAB, answered: FIRST_CHOICE, delivered: false } }),
      '[role="status"]',
    ],
    ["resolved", ask({ resolved: true }), '[data-testid="chat-ask-resolved"]'],
    [
      "undeliverable",
      ask({ answer: { asked_from_tab: null, answered: null, delivered: false } }),
      '[data-testid="chat-ask-undeliverable"]',
    ],
  ] as const) {
    const phaseHtml = renderToStaticMarkup(<ChatAskCard notification={variant} onAnswer={() => {}} />);
    assert(
      cardStyle(phaseHtml).includes("--ct-yellow"),
      `${label} asks should keep their action-needed tone, got: ${cardStyle(phaseHtml)}`,
    );
    const phaseView = await renderCard(variant, answerThroughStore);
    assert(phaseView.querySelector(marker), `${label} asks should render their distinct status`);
    assert(!phaseView.querySelector('[data-testid="chat-ask-answered"]'), `${label} asks must not render as confirmed answered`);
    assert(!phaseView.querySelector('[data-testid="chat-sent-message"]'), `${label} asks must not render a sent-message bubble`);
  }

  // Once the store owns the tap, the card shows its label and locks the choices.
  await act(async () => root.render(<div />));
  const taps: Array<[string, string]> = [];
  const tapsOnce = (id: string, label: string) => { taps.push([id, label]); };
  const fresh = await renderCard(ask(), tapsOnce);
  assert(fresh.querySelector('[data-testid="chat-ask-body"]')?.textContent === ask().body, "the full question shows by default");
  const [first] = choiceButtons(fresh);
  await act(async () => first.click());
  await renderCard(ask({ answer_pending: true }), tapsOnce);
  await act(async () => first.click());
  assert(taps.length === 1 && taps[0][0] === "ask-1" && taps[0][1] === FIRST_CHOICE, `one tap reaches the store once, got ${JSON.stringify(taps)}`);
  assert(fresh.querySelector('[data-testid="chat-ask-sending"]')?.textContent?.includes(FIRST_CHOICE), "the chosen label shows while sending");
  assert(choiceButtons(fresh).every((button) => (button as HTMLButtonElement).disabled), "every choice locks after a tap");
  await renderCard(ask({ answer_error: "Refused" }), tapsOnce);
  assert(fresh.querySelector('[role="alert"] details pre')?.textContent === "Refused", "a refusal shows on the tapped card");
  assert(choiceButtons(fresh).every((button) => !(button as HTMLButtonElement).disabled), "a refusal reopens the choices");
  await renderCard(ask({ answer: { asked_from_tab: ASKING_TAB, answered: FIRST_CHOICE, delivered: true } }), tapsOnce);
  assert(fresh.querySelector('[data-testid="chat-ask-answered"]')?.textContent?.includes(FIRST_CHOICE), "the recorded answer replaces the sending state");
  const collapse = fresh.querySelector('[aria-expanded="true"]') as HTMLElement;
  await act(async () => collapse.click());
  assert(!fresh.querySelector('[data-testid="chat-ask-body"]'), "the question body still collapses");

  await act(async () => root.unmount());
  console.log(`chat_ask_card tests: ${checked} assertions passed`);
}

void run();
