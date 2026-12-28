import React from "react";
import { createRoot } from "react-dom/client";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ToolCallBubble } from "../ToolCallBubble";
import { CommandCard } from "./CommandCard";
import { act, assertThemeTokens, event, render as renderFixture } from "./cardTestSetup";
import { ChatBlockHostProvider } from "../blocks/ChatBlockHost";
import { openMessageMenu, closeMessageMenu } from "../messageMenu.testSupport";

const render = (node: React.ReactElement) => renderFixture(node, true);

const host = await render(<ChatBlockHostProvider value={{ renderMenu: ({ items }) => <>{items.map(item => <button key={item.label} onClick={item.onSelect}>{item.label}</button>)}</> }}><CommandCard event={event({ kind: "command", summary: "run command", detail: "echo hi" })} expanded onToggle={() => {}} /></ChatBlockHostProvider>);
if (!host.textContent?.includes("command") || host.querySelector('[data-testid="message-raw-content"]')) throw new Error("formatted command card must hide the full invocation");
const rawButton = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Details");
if (!rawButton) throw new Error("command details action is missing");
await act(async () => rawButton?.click());
if (host.querySelector('[data-testid="message-raw-content"]')?.textContent !== "echo hi") throw new Error("raw command card must show the full invocation");
if (host.querySelector('[data-testid="toolcard-command-open"]')) throw new Error("per-card command opener must not render");
if (!host.querySelector('[data-testid="toolcard-spinner"]')) throw new Error("command card state regression");
assertThemeTokens(["--ct-fg", "--ct-muted-fg", "--ct-blue", "--ct-border", "--ct-surface", "--ct-green", "--ct-yellow", "--ct-red"]);
const collapsed = await render(<CommandCard event={event({ kind: "command", result: "first line\n\nlast output", phase: "result", status: "success" })} expanded={false} onToggle={() => {}} />);
const tail = collapsed.querySelector('[data-testid="toolcard-result-tail"]');
if (tail || collapsed.textContent?.includes("last output")) throw new Error("settled command output must stay inside the opened row");
const empty = await render(<CommandCard event={event({ kind: "command", result: "  \n", phase: "result", status: "success" })} expanded={false} onToggle={() => {}} />);
if (empty.querySelector('[data-testid="toolcard-result-tail"]')) throw new Error("empty command result tail should be absent");
const matchingTitle = await render(
  <CommandCard
    event={event({
      kind: "command",
      title: "git status -sb",
      phase: "result",
      status: "success",
      message: { id: "m-cmd", role: "tool", content: "", toolInput: { CommandLine: "git status -sb" }, toolTitle: "git status -sb" },
    })}
    expanded={false}
    onToggle={() => {}}
  />,
);
const matchingSummary = matchingTitle.querySelector('[data-testid="toolcard-summary"]');
if (!matchingSummary || matchingSummary.className.includes("hidden") || matchingSummary.textContent !== "git status -sb") {
  throw new Error("inline command card must keep summary visible when title equals CommandLine");
}

const data = "tbhv";
function CompletedImageCard() {
  const [expanded, setExpanded] = React.useState(false);
  return <CommandCard event={event({
    kind: "command", status: "success",
    message: { id: "media", type: "tool_call", content: "", attachments: [{ id: "opaque", mimeType: "image/png", data }] },
  })} expanded={expanded} onToggle={() => setExpanded(open => !open)} />;
}
const imageCard = await render(<CompletedImageCard />);
const expand = imageCard.querySelector<HTMLButtonElement>('button[aria-label="Show full command"]');
if (!expand || expand.disabled) throw new Error("completed image output must enable the command disclosure");
await act(async () => expand.click());
if (imageCard.querySelector("img")?.getAttribute("src") !== `data:image/png;base64,${data}`) {
  throw new Error("expanded command must render its intact inline attachment");
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const longUnicodeFailure = `head/${"🌎".repeat(2000)}\n[7716 bytes omitted]\n${"🌎".repeat(2000)}\nfatal: 日本語 error`;
const failedCard = await render(
  <CommandCard
    event={event({
      kind: "command",
      title: "ACP failure",
      status: "error",
      exitCode: 2,
      backgroundTaskId: "term-fail",
      result: longUnicodeFailure,
      message: { id: "fail-1", type: "tool_call", content: "", toolStatus: "failed", toolExitCode: 2, toolBackgroundTaskId: "term-fail" },
    })}
    expanded
    onToggle={() => {}}
  />,
);
const failedPre = failedCard.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
const earlierToggle = failedCard.querySelector<HTMLButtonElement>('[data-testid="tool-output-earlier-toggle"]');
if (!failedPre || failedPre.getAttribute("data-output-view") !== "tail") throw new Error("failed command must open on its error tail");
if (!failedPre.textContent?.includes("fatal: 日本語 error") || failedPre.textContent.includes("head/")) {
  throw new Error("failed command tail must expose final Unicode error immediately");
}
if (hasLoneSurrogate(failedPre.textContent)) throw new Error("failed command tail split a UTF-16 surrogate pair");
if (!earlierToggle || earlierToggle.getAttribute("aria-expanded") !== "false" || earlierToggle.getAttribute("aria-controls") !== failedPre.id) {
  throw new Error("earlier output toggle must be wired to the output element");
}
if (failedCard.querySelector('[data-testid="toolcard-exit-code"]')?.textContent !== "failed · exit 2") {
  throw new Error("failed command with known exit must group status and exit code once");
}
if (failedCard.querySelector('[role="timer"]')) throw new Error("grouped failed command must not duplicate failed status");
if (failedCard.querySelector('[data-testid="toolcard-background"]')) throw new Error("settled failed command must not show stale background label");
await act(async () => earlierToggle.click());
const expandedPre = failedCard.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
if (!expandedPre || expandedPre.getAttribute("data-output-view") !== "full" || expandedPre.textContent !== longUnicodeFailure) {
  throw new Error("expanding earlier output must preserve full text, chronological order, and omitted middle indicator");
}
if (earlierToggle.getAttribute("aria-expanded") !== "true") throw new Error("earlier output toggle must reflect expanded state");
await act(async () => earlierToggle.click());
if (failedCard.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre')?.getAttribute("data-output-view") !== "tail") {
  throw new Error("toggling earlier output closed must return to the error tail");
}

const multiLineFailure = `${Array.from({ length: 40 }, (_, index) => `step ${index + 1}`).join("\n")}\nerror: missing symbol`;
const multiLineCard = await render(
  <CommandCard
    event={event({ kind: "command", status: "error", exitCode: 1, result: multiLineFailure })}
    expanded
    onToggle={() => {}}
  />,
);
const multiLinePre = multiLineCard.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
const multiLineToggle = multiLineCard.querySelector<HTMLButtonElement>('[data-testid="tool-output-earlier-toggle"]');
if (!multiLinePre?.textContent?.includes("error: missing symbol") || multiLinePre.textContent.includes("step 1\n")) {
  throw new Error("multi-line failed command must show final error lines first");
}
if (!multiLineToggle?.textContent?.includes("29 lines")) {
  throw new Error(`multi-line earlier output toggle should report omitted lines: ${multiLineToggle?.textContent}`);
}

const longSuccess = await render(
  <CommandCard
    event={event({
      kind: "command",
      status: "success",
      exitCode: 0,
      backgroundTaskId: "term-ok",
      result: multiLineFailure,
      message: { id: "ok-1", type: "tool_call", content: "", toolStatus: "completed", toolExitCode: 0, toolBackgroundTaskId: "term-ok" },
    })}
    expanded
    onToggle={() => {}}
  />,
);
if (longSuccess.querySelector('[data-testid="tool-output-earlier-toggle"]')) {
  throw new Error("successful command output must keep normal head presentation");
}
if (longSuccess.querySelector('[data-testid="toolcard-background"]')) {
  throw new Error("completed command must not keep a stale background chip");
}

const liveRunning = await render(
  <CommandCard
    event={event({
      kind: "command",
      title: "ACP success",
      status: "pending",
      backgroundTaskId: "term-live",
      result: "working 🌍",
      message: { id: "run-1", type: "tool_call", content: "", toolStatus: "running", toolBackgroundTaskId: "term-live" },
    })}
    expanded={false}
    onToggle={() => {}}
  />,
);
if (liveRunning.querySelector('[role="timer"]') || liveRunning.textContent?.includes("Running")) {
  throw new Error("running command without timer must not duplicate Running text beside the spinner");
}
const liveMenu = await openMessageMenu(liveRunning);
if (liveMenu.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label") !== "running") {
  throw new Error("running command must retain accessible running status");
}
if (!liveMenu.querySelector('[data-testid="toolcard-background"]')) {
  throw new Error("live background command must keep its background chip");
}
if (liveMenu.querySelector('[data-testid="chat-live-command-output"]')?.textContent !== "working 🌍") {
  throw new Error("live command must preserve its live output line");
}
await closeMessageMenu(liveRunning);

const untimedLiveExpanded = await render(
  <CommandCard
    event={event({
      kind: "command",
      title: "ACP success",
      status: "pending",
      result: "working 🌍",
      message: { id: "run-untimed-open", type: "tool_call", content: "", toolStatus: "running" },
    })}
    expanded
    onToggle={() => {}}
  />,
);
if (untimedLiveExpanded.querySelector('[data-testid="toolcard-spinner"]')) {
  throw new Error("expanded live running command must not duplicate inner Running indicator when header already conveys running status");
}
if ((await openMessageMenu(untimedLiveExpanded)).querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label") !== "running") {
  throw new Error("expanded live running command must retain accessible running status in header");
}
await closeMessageMenu(untimedLiveExpanded);

const timedHost = document.createElement("div");
document.body.append(timedHost);
const timedRoot = createRoot(timedHost);
try {
  await act(async () =>
    timedRoot.render(
      <CommandCard
        event={event({
          kind: "command",
          status: "pending",
          result: "line 1\nline 2",
          message: { id: "run-timed", type: "tool_call", content: "", toolStatus: "running", toolStartedAtMs: Date.now() - 5000 },
        })}
        expanded
        onToggle={() => {}}
      />,
    ),
  );
  if (!/^\d+:\d{2}$/.test(timedHost.querySelector('[role="timer"]')?.textContent ?? "")) {
    throw new Error("timed running command must keep its elapsed timer");
  }
  if (timedHost.querySelector('[data-testid="toolcard-spinner"]')) {
    throw new Error("expanded timed running command must not duplicate Running in the body");
  }
  if (timedHost.querySelector('[data-testid="tool-output-earlier-toggle"]')) {
    throw new Error("live command output must not switch to error tail collapse");
  }
} finally {
  await act(async () => timedRoot.unmount());
  timedHost.remove();
}

const retainedMixedFailure = `${Array.from({ length: 125 }, (_, index) => `LINE-${String(index + 1).padStart(3, "0")} Сборка проверка 🌍 👩🏽‍💻 ${"diagnostic ".repeat(8).trim()}`).join("\n")}\nFATAL-SOL-MIXED: ошибка завершения 🚨`;
const retainedHost = document.createElement("div");
document.body.append(retainedHost);
const retainedRoot = createRoot(retainedHost);
try {
  const baseMessage: NormalizedChatMessage = {
    id: "retained-cmd-mixed",
    type: "tool_call",
    content: "",
    toolId: "retained-cmd-mixed",
    toolKind: "command",
    toolSummary: "fixture-command --redacted",
    toolDetail: "fixture-command --redacted",
    toolInput: { command: "fixture-command --redacted" },
    toolStatus: "running",
    toolStartedAtMs: Date.now() - 4000,
    toolBackgroundTaskId: "term-ret-mixed",
    toolResult: "working one\nworking two",
  };
  const renderRetained = async (message: NormalizedChatMessage, open: boolean) => {
    await act(async () =>
      retainedRoot.render(<ToolCallBubble message={message} expanded={open} onToggle={() => {}} />),
    );
  };
  await renderRetained(baseMessage, true);
  const initialCard = retainedHost.querySelector('[data-testid="chat-tool-call"]');
  if (!/^\d+:\d{2}$/.test(retainedHost.querySelector('[role="timer"]')?.textContent ?? "")) {
    throw new Error("retained running command must show its header elapsed timer");
  }
  if (retainedHost.querySelector('[data-testid="toolcard-spinner"]')) {
    throw new Error("retained timed running command must not duplicate Running in StreamedCommandDetail");
  }
  if (!(await openMessageMenu(retainedHost)).querySelector('[data-testid="toolcard-background"]')) {
    throw new Error("retained running command must keep its live background chip");
  }
  await closeMessageMenu(retainedHost);
  if (!retainedHost.querySelector('[data-testid="toolcard-result"]')?.textContent?.includes("working two")) {
    throw new Error("retained running command must show live output");
  }

  const failedMessage: NormalizedChatMessage = {
    ...baseMessage,
    toolStatus: "failed",
    toolError: true,
    toolExitCode: 23,
    toolResult: retainedMixedFailure,
  };
  await renderRetained(failedMessage, true);
  if (retainedHost.querySelector('[data-testid="chat-tool-call"]') !== initialCard) {
    throw new Error("retained running -> failed transition must keep the same card mounted");
  }
  if (retainedHost.querySelector('[data-testid="toolcard-exit-code"]')?.textContent !== "failed · exit 23") {
    throw new Error("retained failed command must group failure and exit code once");
  }
  if (retainedHost.querySelector('[role="timer"]') || retainedHost.querySelector('[data-testid="toolcard-spinner"]')) {
    throw new Error("retained failed command must clear running indicators");
  }
  if (retainedHost.querySelector('[data-testid="toolcard-background"]')) {
    throw new Error("retained failed command must drop stale background chip");
  }
  const retainedPre = retainedHost.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
  const retainedToggle = retainedHost.querySelector<HTMLButtonElement>('[data-testid="tool-output-earlier-toggle"]');
  if (!retainedPre || retainedPre.getAttribute("data-output-view") !== "tail") {
    throw new Error("retained failed command must open on its error tail through StreamedCommandDetail");
  }
  if (!retainedPre.textContent?.startsWith("LINE-") || !retainedPre.textContent.includes("FATAL-SOL-MIXED: ошибка завершения 🚨") || retainedPre.textContent.includes("LINE-001")) {
    throw new Error("retained failed command tail must start on a whole line and expose the final mixed Unicode error immediately");
  }
  if (hasLoneSurrogate(retainedPre.textContent)) throw new Error("retained failed command tail split a UTF-16 surrogate pair");
  if (!retainedToggle || retainedToggle.getAttribute("aria-expanded") !== "false" || Boolean(retainedToggle.style.background)) {
    throw new Error("retained failed command must expose a quiet Show earlier output link");
  }
  await act(async () => retainedToggle.click());
  if (retainedHost.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre')?.textContent !== retainedMixedFailure) {
    throw new Error("retained failed command earlier output toggle must restore full verbatim output");
  }
  await renderRetained(failedMessage, false);
  await renderRetained(failedMessage, true);
  const reopenedPre = retainedHost.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
  if (!reopenedPre || reopenedPre.getAttribute("data-output-view") !== "tail" || !reopenedPre.textContent?.includes("FATAL-SOL-MIXED: ошибка завершения 🚨")) {
    throw new Error("reopening retained failed command must expose the error tail again");
  }
} finally {
  await act(async () => retainedRoot.unmount());
  retainedHost.remove();
}

const retainedAsciiFailure = `HEAD-${"ASCII_DIAGNOSTIC_".repeat(700)}FATAL-SOL-ASCII`;
const retainedAsciiHost = document.createElement("div");
document.body.append(retainedAsciiHost);
const retainedAsciiRoot = createRoot(retainedAsciiHost);
try {
  const asciiStart: NormalizedChatMessage = {
    id: "retained-cmd-ascii",
    type: "tool_call",
    content: "",
    toolId: "retained-cmd-ascii",
    toolKind: "command",
    toolSummary: "fixture-command --ascii",
    toolDetail: "fixture-command --ascii",
    toolInput: { command: "fixture-command --ascii" },
    toolStatus: "running",
    toolStartedAtMs: Date.now() - 2000,
  };
  await act(async () =>
    retainedAsciiRoot.render(<ToolCallBubble message={asciiStart} expanded={false} onToggle={() => {}} />),
  );
  const asciiFailed: NormalizedChatMessage = {
    ...asciiStart,
    toolStatus: "failed",
    toolError: true,
    toolExitCode: 91,
    toolResult: retainedAsciiFailure,
  };
  await act(async () =>
    retainedAsciiRoot.render(<ToolCallBubble message={asciiFailed} expanded onToggle={() => {}} />),
  );
  const asciiPre = retainedAsciiHost.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
  const asciiToggle = retainedAsciiHost.querySelector<HTMLButtonElement>('[data-testid="tool-output-earlier-toggle"]');
  if (!asciiPre || asciiPre.getAttribute("data-output-view") !== "tail" || !asciiPre.textContent?.startsWith("…") || !asciiPre.textContent.includes("FATAL-SOL-ASCII") || asciiPre.textContent.includes("HEAD-")) {
    throw new Error("retained long ASCII failure must retain the single-line marker and expose final FATAL token on initial expand");
  }
  if (!asciiToggle) throw new Error("retained long ASCII failure must expose Show earlier output toggle");
  await act(async () => asciiToggle.click());
  if (retainedAsciiHost.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre')?.textContent !== retainedAsciiFailure) {
    throw new Error("retained long ASCII failure toggle must reveal full 11920-char output");
  }
} finally {
  await act(async () => retainedAsciiRoot.unmount());
  retainedAsciiHost.remove();
}

const untimedRetainedHost = document.createElement("div");
document.body.append(untimedRetainedHost);
const untimedRetainedRoot = createRoot(untimedRetainedHost);
try {
  await act(async () =>
    untimedRetainedRoot.render(
      <ToolCallBubble
        message={{
          id: "retained-untimed-run",
          type: "tool_call",
          content: "",
          toolId: "retained-untimed-run",
          toolKind: "command",
          toolSummary: "fixture-running --untimed",
          toolDetail: "fixture-running --untimed",
          toolInput: { command: "fixture-running --untimed" },
          toolStatus: "running",
          toolResult: "working one\nworking two",
        }}
        expanded
        onToggle={() => {}}
      />,
    ),
  );
  if (untimedRetainedHost.querySelector('[data-testid="toolcard-spinner"]')) {
    throw new Error("retained running card must omit inner Running text and dot");
  }
  if (!untimedRetainedHost.querySelector('[data-testid="toolcard-result"]')?.textContent?.includes("working two")) {
    throw new Error("untimed retained running card must keep live output visible");
  }
} finally {
  await act(async () => untimedRetainedRoot.unmount());
  untimedRetainedHost.remove();
}

console.log("command card tests: passed");
