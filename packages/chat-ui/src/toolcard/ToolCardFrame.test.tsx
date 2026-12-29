import { MessageMarkerReason } from "../MessageMarker";
import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ToolEvent, ToolEventKind } from "@codeterm/chat-core";
import { CommandCard } from "./CommandCard";
import { GenericCard } from "./GenericCard";
import { ChatBlockHostProvider } from "../blocks/ChatBlockHost";
import { CompactToolRowsProvider } from "../useCompactToolRow";
import { ToolCardFrame } from "./ToolCardFrame";
import { toolKindVisual } from "./toolKindVisual";
import { DEFAULT_THEME, themeToCSS } from "../../../../src/lib/themeCss";

const window = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({ window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function event(overrides: Partial<ToolEvent> = {}): ToolEvent {
  return { id: "id", phase: "call", status: "pending", kind: "command", summary: "run preview", detail: "echo preview", message: { id: "id", type: "tool_call", content: "" }, ...overrides };
}

async function render(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ChatBlockHostProvider value={{ renderMenu: ({ items, marker }) => <><MessageMarkerReason marker={marker} />{items.map(item =>
    <button key={item.label} onClick={item.onSelect}>{item.label}</button>)}</> }}>{node}</ChatBlockHostProvider>));
  return { host, root };
}

const { host } = await render(<CommandCard event={event()} expanded={false} onToggle={() => {}} />);
for (const outcome of [
  { status: "success" as const, exitCode: 0, expected: "success" },
  { status: "success" as const, exitCode: 7, expected: "error" },
  { status: "error" as const, exitCode: 0, expected: "error" },
]) {
  const { host: closed } = await render(<CommandCard event={event(outcome)} expanded={false} onToggle={() => {}} />);
  const status = closed.querySelector('[data-testid="toolcard-status"]');
  if (status?.getAttribute("aria-label") !== outcome.expected) throw new Error("settled row must retain its truthful accessible outcome");
  if (outcome.expected === "success" && status?.querySelector("svg")) throw new Error("ordinary success must have no mark");
  if (!closed.querySelector('[data-testid="toolcard-exit-code"]')?.textContent?.includes(String(outcome.exitCode))) throw new Error("marker details must retain the exact exit code");
}
for (const source of [{toolInput:{changes:{opaque:{value:17}}}}, {toolResult:"opaque raw patch"}]) {
  const message = {id:"unknown", type:"tool_call" as const, content:"", ...source};
  const {host: rawHost} = await render(<ToolCardFrame event={event({kind:"edit", summary:"", detail:undefined, result:source.toolResult, message})} expanded onToggle={() => {}}><span /></ToolCardFrame>);
  const button = [...rawHost.querySelectorAll("button")].find(node => node.textContent === "Details");
  if (!button) throw new Error("raw payload disclosure missing");
  await act(async () => button.click());
  if (!rawHost.textContent?.includes("opaque")) throw new Error("unknown edit payload must remain visible");
}
if (!host.querySelector('button[aria-label="Show full command"]') || !host.textContent?.includes("echo preview")) throw new Error(`summary row regression: ${host.textContent}`);
if (!host.querySelector("svg")) throw new Error("glyph regression");
if (host.querySelector('[data-testid="toolcard-command"]')) throw new Error("command should start hidden");
if (host.querySelector('[data-testid="raw-command-disclosure"]')) throw new Error("collapsed card must hide its raw command disclosure");
if (host.querySelector('[data-testid="toolcard-command-open"]')) throw new Error("per-card command opener must not render");
if (host.querySelector<HTMLElement>("[style*='border-left']")) throw new Error("left rail found");

const { host: errorHost } = await render(
  <ToolCardFrame event={event({ kind: "search", status: "error" })} expanded={true} onToggle={() => {}}>
    <span>details</span>
  </ToolCardFrame>,
);
if (errorHost.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label") !== "error") throw new Error("error status regression");
const detailsToggle = errorHost.querySelector('button[aria-expanded="true"]');
const detailsId = detailsToggle?.getAttribute("aria-controls");
const detailsRegion = detailsId ? errorHost.querySelector<HTMLElement>(`#${detailsId}`) : null;
if (!detailsRegion?.textContent?.includes("details")) throw new Error("expanded tool details must show supplied content");
if (detailsRegion.querySelector('[data-testid="message-raw-content"]')) throw new Error("raw command must stay behind the menu");

const usedThemeVars = [
  "--ct-border", "--ct-surface", "--ct-muted-fg", "--ct-red", "--ct-yellow", "--ct-green",
  "--ct-blue", "--ct-cyan", "--ct-magenta", "--ct-orange", "--ct-accent",
];
const themeVars = themeToCSS(DEFAULT_THEME);
for (const variable of usedThemeVars) {
  if (!(variable in themeVars)) throw new Error(`missing theme token ${variable}`);
}
for (const kind of Object.keys(toolKindVisual) as ToolEventKind[]) {
  const variable = toolKindVisual[kind].color.match(/var\((--ct-[^)]+)\)/)?.[1];
  if (!variable || !(variable in themeVars)) throw new Error(`un-themed color for ${kind}`);
}

console.log("tool card frame tests: 5/5 passed");

for (const kind of ["generic", "command"] as const) {
  const call = event({ id: `menu-only-${kind}`, kind, status: "success", detail: kind === "command" ? "echo opaque-command" : undefined,
    message: { id: `menu-only-${kind}`, type: "tool_call", content: "", toolInput: kind === "generic" ? { opaque: "input-only" } : undefined } });
  function MenuOnlyCard() {
    const [expanded, setExpanded] = React.useState(false);
    const Card = kind === "generic" ? GenericCard : CommandCard;
    return <Card event={call} expanded={expanded} onToggle={() => setExpanded(value => !value)} />;
  }
  const rendered = await render(<MenuOnlyCard />);
  try {
    const toggle = rendered.host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    if (!toggle || toggle.disabled) throw new Error(`${kind} must open its menu even without display output`);
    await act(async () => toggle.click());
    const details = [...rendered.host.querySelectorAll("button")].find(button => button.textContent === "Details");
    if (!details) throw new Error(`${kind} technical details are unreachable`);
    await act(async () => details.click());
    const raw = rendered.host.querySelector('[data-testid="message-raw-content"]')?.textContent;
    if (!raw?.includes(kind === "generic" ? "input-only" : "echo opaque-command")) throw new Error(`${kind} lost its source payload`);
    if (kind === "command" && ![...rendered.host.querySelectorAll("button")].some(button => button.textContent === "Copy command")) throw new Error("outputless command lost its Copy action");
  } finally { await act(async () => rendered.root.unmount()); rendered.host.remove(); }
}


const { host: communicationHost } = await render(
  <ChatBlockHostProvider value={{ renderMenu: ({ items, marker }) => <><MessageMarkerReason marker={marker} />{items.map(item =>
    <button key={item.label} aria-pressed={item.checked} onClick={item.onSelect}>{item.label}</button>)}</> }}>
    <ToolCardFrame communication event={event({ kind: "generic", detail: "opaque diagnostics" })} expanded onToggle={() => {}}>
      <p>Visible message</p>
    </ToolCardFrame>
  </ChatBlockHostProvider>,
);
const technicalToggle = [...communicationHost.querySelectorAll("button")].find(button => button.textContent === "Details");
if (!technicalToggle || communicationHost.querySelector('[data-testid="message-raw-content"]')) throw new Error("technical details must start hidden");
await act(async () => technicalToggle.click());
if (!communicationHost.querySelector('[data-testid="message-raw-content"]')?.textContent?.includes("opaque diagnostics")) throw new Error("menu must reveal technical details");
await act(async () => technicalToggle.click());
if (communicationHost.querySelector('[data-testid="message-raw-content"]')) throw new Error("menu must hide technical details");

const uncertainInterrupted = await render(
  <ToolCardFrame
    event={event({
      kind: "command",
      title: "ACP cancellation",
      summary: "User cancelled command",
      result: "cancelled by user",
      status: "interrupted",
      interrupted: true,
      backgroundTaskId: "term-int",
      message: { id: "int-1", type: "tool_call", content: "", toolStatus: "interrupted", toolInterrupted: true, toolBackgroundTaskId: "term-int" },
    })}
    expanded={false}
    onToggle={() => {}}
  >
    <span />
  </ToolCardFrame>,
);
if (uncertainInterrupted.host.querySelector('[data-testid="toolcard-interrupted"]')?.textContent !== "interrupted") {
  throw new Error("uncertain interruption must stay interrupted and never infer cancellation from prose");
}
if (uncertainInterrupted.host.querySelector('[data-testid="toolcard-stopped"]')) {
  throw new Error("uncertain interruption must not render intentional stop badge");
}
if (uncertainInterrupted.host.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label") !== "interrupted") {
  throw new Error("uncertain interruption must keep interrupted accessible status");
}
if (uncertainInterrupted.host.querySelector('[data-testid="toolcard-background"]')) {
  throw new Error("interrupted command must drop stale background label");
}

const explicitCancelled = await render(
  <ToolCardFrame
    event={event({
      kind: "command",
      title: "ACP cancellation",
      status: "success",
      backgroundTaskId: "term-cancel",
      message: {
        id: "cancel-1",
        type: "tool_call",
        content: "",
        toolStatus: "cancelled" as unknown as ToolEvent["message"]["toolStatus"],
        toolInterrupted: true,
        toolBackgroundTaskId: "term-cancel",
      },
    })}
    expanded={false}
    onToggle={() => {}}
  >
    <span />
  </ToolCardFrame>,
);
const cancelledCard = explicitCancelled.host.querySelector('[data-testid="chat-tool-call"]');
if (cancelledCard?.getAttribute("data-tool-status") !== "interrupted" || cancelledCard.hasAttribute("data-live")) {
  throw new Error("explicit cancellation must settle statically without inventing success or live state");
}
if (explicitCancelled.host.querySelector('[data-testid="toolcard-stopped"]')?.textContent !== "cancelled") {
  throw new Error("explicit cancellation must show cancelled badge");
}
if (explicitCancelled.host.querySelector('[data-testid="toolcard-interrupted"]')) {
  throw new Error("explicit cancellation must not duplicate interrupted badge");
}
if (explicitCancelled.host.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label") !== "cancelled") {
  throw new Error("explicit cancellation must expose cancelled accessible status");
}
if (explicitCancelled.host.querySelector('[data-testid="toolcard-background"]')) {
  throw new Error("explicit cancellation must drop stale background label");
}

const explicitStopped = await render(
  <ToolCardFrame
    event={event({
      kind: "command",
      status: "pending",
      message: {
        id: "stop-1",
        type: "tool_call",
        content: "",
        toolStatus: "stopped" as unknown as ToolEvent["message"]["toolStatus"],
      },
    })}
    expanded={false}
    onToggle={() => {}}
  >
    <span />
  </ToolCardFrame>,
);
if (explicitStopped.host.querySelector('[data-testid="toolcard-stopped"]')?.textContent !== "stopped") {
  throw new Error("explicit stopped status must render stopped badge");
}
if (explicitStopped.host.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label") !== "stopped") {
  throw new Error("explicit stopped status must expose stopped accessible status");
}

const groupedFailure = await render(
  <ToolCardFrame
    event={event({
      kind: "command",
      status: "error",
      exitCode: 2,
      backgroundTaskId: "term-err",
      message: { id: "err-1", type: "tool_call", content: "", toolStatus: "failed", toolExitCode: 2, toolBackgroundTaskId: "term-err" },
    })}
    expanded
    onToggle={() => {}}
  >
    <span />
  </ToolCardFrame>,
);
if (groupedFailure.host.querySelector('[data-testid="toolcard-exit-code"]')?.textContent !== "failed · exit 2") {
  throw new Error("failed command with exit code must group status and exit code once");
}
if (groupedFailure.host.querySelector('[role="timer"]')) {
  throw new Error("grouped failure must not render a duplicate failed progress chip");
}
if (groupedFailure.host.querySelector('[data-testid="toolcard-background"]')) {
  throw new Error("failed command must not keep stale background chip");
}
if (groupedFailure.host.querySelectorAll('[role="region"] [data-testid="toolcard-outcome-facts"] > span').length !== 1) {
  throw new Error("grouped failure row should render one combined outcome fact");
}

function NarrowSurface({ children }: { children: React.ReactNode }) {
  const surface = useRef<HTMLDivElement>(null);
  return <CompactToolRowsProvider surfaceRef={surface}><div ref={surface}>{children}</div></CompactToolRowsProvider>;
}

const originalBounds = HTMLElement.prototype.getBoundingClientRect;
HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  return { ...originalBounds.call(this), width: 390 };
};
let compactRoot: ReturnType<typeof createRoot> | null = null;
try {
  const compactFailure = await render(
    <NarrowSurface>
      <ToolCardFrame
        event={event({
          kind: "command",
          status: "error",
          exitCode: 91,
          backgroundTaskId: "term-narrow",
          message: { id: "err-narrow", type: "tool_call", content: "", toolStatus: "failed", toolExitCode: 91, toolBackgroundTaskId: "term-narrow" },
        })}
        expanded={false}
        onToggle={() => {}}
      >
        <span />
      </ToolCardFrame>
    </NarrowSurface>,
  );
  compactRoot = compactFailure.root;
  const compactExit = compactFailure.host.querySelector('[data-testid="toolcard-exit-code"]');
  if (!compactExit?.textContent?.includes("91")) throw new Error("390px marker details must retain the exact exit code");
  if (!compactFailure.host.querySelector('[data-testid="toolcard-status"][aria-label="error"]')) {
    throw new Error("compact 390px failure must retain error status icon");
  }
  if (compactFailure.host.querySelector('[data-testid="toolcard-background"]')) {
    throw new Error("compact 390px failure must not show stale background label");
  }
} finally {
  if (compactRoot) await act(async () => compactRoot?.unmount());
  HTMLElement.prototype.getBoundingClientRect = originalBounds;
}
