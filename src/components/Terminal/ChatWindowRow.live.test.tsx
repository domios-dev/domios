import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MessageBubble } from "@codeterm/chat-ui";
import { ChatBlockHostProvider } from "../../../packages/chat-ui/src/blocks/ChatBlockHost";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatWindowRow } from "./ChatWindowRow";
import { chatLiveOperationLabel } from "./chatTranscriptActivity";
import { liveCompactionLabel, ChatLiveTail, ChatLiveTailSlot } from "./ChatLiveTail";
import { projectChatTurnTail, stabilizeChatTurnTail, type ChatTurnTailCandidate } from "./chatTurnTailModel";
import { useStabilizedChatTurnTail } from "./useChatTurnTail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

const operation = (toolStatus: NonNullable<NormalizedChatMessage["toolStatus"]>): NormalizedChatMessage => ({
  id: "operation",
  type: "tool_call",
  content: "",
  toolId: "operation",
  toolKind: "command",
  toolSummary: "gh run view 39149606573 --repo rollacode/codeterm",
  toolDetail: "gh run view 39149606573 --repo rollacode/codeterm --job 1",
  toolInput: { cmd: "gh run view 39149606573 --repo rollacode/codeterm --job 1" },
  toolStatus,
  toolStartedAtMs: 1_000,
  ...(toolStatus === "completed" ? { toolCompletedAtMs: 5_000, toolDurationMs: 4_000 } : {}),
});

async function renderOperation(message: NormalizedChatMessage) {
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const liveActivityLabel = message.toolStatus === "running" ? chatLiveOperationLabel(message) : undefined;
  await act(async () => root?.render(
    <ChatBlockHostProvider value={{ renderMenu: ({ items }) => <>{items.map(item => <button key={item.label} onClick={item.onSelect}>{item.label}</button>)}</> }}><ChatWindowRow key={message.id} message={message} liveActivityLabel={liveActivityLabel}>
      <MessageBubble message={message} />
    </ChatWindowRow></ChatBlockHostProvider>,
  ));
  return host;
}

it("keeps one accessible tool row and settles the same card in place", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(6_000);
  const running = await renderOperation({
    ...operation("running"), toolResult: "old\nline 1\nline 2\nline 3\nline 4\n",
  });
  const row = running.querySelector<HTMLElement>('[data-chat-window-row="operation"]');
  const card = running.querySelector('[data-testid="chat-tool-call"]');
  expect(row?.getAttribute("role")).toBe("status");
  expect(row?.getAttribute("aria-live")).toBe("polite");
  expect(row?.getAttribute("aria-label")).toContain("gh run view");
  expect(running.querySelectorAll('[data-chat-window-row="operation"]')).toHaveLength(1);
  expect(running.querySelectorAll('[data-testid="chat-tool-call"]')).toHaveLength(1);
  expect(running.querySelector('[data-testid="toolcard-summary"]')?.textContent).toContain("gh run view");
  expect(running.querySelector('[role="timer"]')?.textContent).toBe("Running · 5s");
  const output = running.querySelector('[data-testid="chat-live-command-output"]');
  // One line, the newest, inside the header: the card never grows a strip under it, so nothing moves when it ends.
  expect(output?.textContent).toBe("line 4");
  expect(output?.getAttribute("aria-hidden")).toBe("true");
  expect(output?.closest(".ct-card__header")).not.toBeNull();
  const expand = running.querySelector<HTMLButtonElement>('button[aria-label="Show full command"]');
  expect(expand).not.toBeNull();
  expect(expand?.getAttribute("aria-expanded")).toBe("false");
  const detailsId = expand?.getAttribute("aria-controls");
  expect(detailsId).toBeTruthy();
  expect(document.getElementById(detailsId!)?.hidden).toBe(true);
  await act(async () => expand?.click());
  expect(expand?.getAttribute("aria-expanded")).toBe("true");
  const revealRawCommand = [...running.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Details");
  expect(revealRawCommand).toBeDefined();
  await act(async () => revealRawCommand?.click());
  expect(running.querySelector('[data-testid="message-raw-content"]')?.textContent)
    .toContain("gh run view 39149606573 --repo rollacode/codeterm --job 1");

  const completed = await renderOperation(operation("completed"));
  expect(completed.querySelector('[data-chat-window-row="operation"]')).toBe(row);
  expect(completed.querySelector('[data-testid="chat-tool-call"]')).toBe(card);
  expect(completed.querySelector('button[aria-expanded="true"]')).toBe(expand);
  expect(document.getElementById(detailsId!)?.hidden).toBe(false);
  expect(completed.querySelectorAll('[data-testid="chat-tool-call"]')).toHaveLength(1);
  expect(completed.querySelector('[data-chat-window-row="operation"]')?.hasAttribute("aria-live")).toBe(false);
  expect(completed.querySelector('[data-testid="chat-tool-call"]')?.getAttribute("data-tool-status")).toBe("success");
  expect(completed.querySelector('[role="timer"]')).toBeNull();
  expect(completed.querySelector('[data-testid="chat-live-command-output"]')).toBeNull();
  expect(completed.querySelector('[data-testid="toolcard-status"]')?.getAttribute("role")).toBe("status");
  expect(completed.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label")).toBe("success");
  const durations = completed.querySelectorAll('[data-testid="toolcard-duration"]');
  expect(durations).toHaveLength(1);
  expect(durations[0].getAttribute("aria-label")).toBe("Duration 4000 milliseconds");
  clock.mockRestore();
});

it("rebuilds one live operation row from restored transcript state", async () => {
  const message = {...operation("running"),id:"restored-operation",toolId:"restored-operation"};
  const first = await renderOperation(message);
  expect(first.querySelectorAll('[data-testid="chat-tool-call"]')).toHaveLength(1);
  await act(async () => root?.unmount());
  root = createRoot(host!);
  const restored = await renderOperation(message);
  expect(restored.querySelectorAll('[data-chat-window-row="restored-operation"]')).toHaveLength(1);
  expect(restored.querySelectorAll('[data-testid="chat-tool-call"]')).toHaveLength(1);
  expect(restored.querySelector('[data-chat-window-row="restored-operation"]')?.getAttribute("role")).toBe("status");
  expect(restored.querySelector('button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("false");
});

it.each([true, false])("retains manual expansion %s across a transcript remount and settlement", async expanded => {
  const message = {...operation("running"),id:`manual-${expanded}`,toolId:`manual-${expanded}`};
  const first = await renderOperation(message);
  const toggle = first.querySelector<HTMLButtonElement>('button[aria-expanded]');
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle?.click());
  if (!expanded) await act(async () => toggle?.click());
  await act(async () => root?.unmount());
  root = createRoot(host!);
  const restored = await renderOperation({...message,toolStatus:"completed",toolResult:"opaque-restored-result"});
  const restoredToggle = restored.querySelector<HTMLButtonElement>('button[aria-expanded]');
  expect(restoredToggle?.getAttribute("aria-expanded")).toBe(String(expanded));
  if (!expanded) await act(async () => restoredToggle?.click());
  expect(restored.textContent).toContain("opaque-restored-result");
});

it("echoes a buried running call at the tail with its live label, turn elapsed time after 3s, and a whole-line reveal button", async () => {
  vi.spyOn(Date, "now").mockReturnValue(161_000);
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const timer: NormalizedChatMessage = {
    id: "timer",
    type: "tool_call",
    content: "",
    toolKind: "generic",
    toolTitle: "Run schedule",
    toolStatus: "running",
    toolStartedAtMs: 1_000,
    toolInput: { DurationSeconds: 240, toolSummary: "Check ubunta after reboot" },
  };
  const reply: NormalizedChatMessage = { id: "reply", type: "assistant", content: "Checking in 4 minutes." };
  const candidate = projectChatTurnTail({
    activity: { kind: "working", phase: "work", label: "Working", genericWork: true, active: true },
    surfaceReady: true,
    rows: [{ msg: timer }, { msg: reply }],
    runtimeState: { state: "loaded", active_turn_started_at_ms: 1_000 },
  });
  const view = stabilizeChatTurnTail(null, candidate, 161_000).shown!;
  await act(async () => root?.render(<><div data-chat-window-row="timer" /><ChatLiveTail view={view} /></>));
  const tail = host.querySelector<HTMLElement>('[data-testid="chat-live-tail"]')!;
  expect(tail.getAttribute("data-live")).toBe("true");
  expect(tail.querySelector(".activity-dots")).toBeNull();
  expect(tail.querySelector('[role="status"]')?.textContent).toBe("Using Run schedule");
  expect(tail.querySelector(".ct-chat-live-tail__text")?.textContent).toBe("Using Run schedule");
  expect(tail.querySelector(".ct-chat-live-tail__time")?.textContent).toBe("2m 40s");
  expect(tail.querySelector(".ct-chat-live-tail__time")?.getAttribute("aria-hidden")).toBe("true");
  const card = host.querySelector<HTMLElement>('[data-chat-window-row="timer"]')!;
  card.scrollIntoView = vi.fn();
  const revealBtn = tail.querySelector<HTMLButtonElement>("button.ct-chat-live-tail__button")!;
  expect(revealBtn.getAttribute("aria-label")).toBe("Show running call: Using Run schedule");
  await act(async () => revealBtn.click());
  expect(card.scrollIntoView).toHaveBeenCalledOnce();
});

it("shows the running action instead of a wrapped WindowsApps shell path in the live tail", async () => {
  vi.spyOn(Date, "now").mockReturnValue(266_000);
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const pwsh = '"C:\\\\Users\\\\User\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe"';
  const fakeToken = ["ghp_", "secret1234567890abcdef"].join("");
  const rawCommand = `${pwsh} -Command 'Set-Location C:/Developer/blender-agent-layer;$pad='"'C:/Users/User/.domios/pad'"'; $token="${fakeToken}"; python scripts/render_valley.py --samples 64'`;
  const wrapped: NormalizedChatMessage = {
    id: "wrapped-cmd",
    type: "tool_call",
    content: "",
    toolId: "wrapped-cmd",
    toolKind: "command",
    toolSummary: rawCommand,
    toolDetail: rawCommand,
    toolInput: { command: rawCommand },
    toolStatus: "running",
    toolStartedAtMs: 1_000,
  };
  const reply: NormalizedChatMessage = { id: "reply", type: "assistant", content: "Rendering now." };
  const candidate = projectChatTurnTail({
    activity: { kind: "working", phase: "work", label: "Working", genericWork: true, active: true },
    surfaceReady: true,
    rows: [{ msg: wrapped }, { msg: reply }],
    runtimeState: { state: "loaded", active_turn_started_at_ms: 1_000 },
  });
  const view = stabilizeChatTurnTail(null, candidate, 266_000).shown!;
  await act(async () => root?.render(<><div data-chat-window-row="wrapped-cmd" /><ChatLiveTail view={view} /></>));
  const tail = host.querySelector<HTMLElement>('[data-testid="chat-live-tail"]')!;
  expect(tail.querySelector('[role="status"]')?.textContent).toBe("Running: render_valley.py");
  expect(tail.querySelector(".ct-chat-live-tail__text")?.textContent).toBe("Running: render_valley.py");
  expect(tail.querySelector(".ct-chat-live-tail__time")?.textContent).toBe("4m 25s");
  expect(tail.textContent).not.toContain("WindowsApps");
  expect(tail.textContent).not.toContain("pwsh.exe");
  expect(tail.textContent).not.toContain("Set-Location");
  expect(tail.textContent).not.toContain("$pad");
  expect(tail.textContent).not.toContain(fakeToken.slice(0, 10));
  expect(wrapped.toolDetail).toBe(rawCommand);
  const card = host.querySelector<HTMLElement>('[data-chat-window-row="wrapped-cmd"]')!;
  card.scrollIntoView = vi.fn();
  await act(async () => tail.querySelector<HTMLButtonElement>("button.ct-chat-live-tail__button")!.click());
  expect(card.scrollIntoView).toHaveBeenCalledOnce();
});

it("prefers structured command actions and hides elapsed time before 3s in the live tail", async () => {
  vi.spyOn(Date, "now").mockReturnValue(11_000);
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const rawCommand = '"C:\\\\Users\\\\User\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe" -Command \'rg -n camera_path src\'';
  const search: NormalizedChatMessage = {
    id: "search-cmd",
    type: "tool_call",
    content: "",
    toolId: "search-cmd",
    toolKind: "search",
    toolTitle: "Search camera_path",
    toolSummary: "camera_path",
    toolDetail: rawCommand,
    toolInput: {
      command: rawCommand,
      toolSummary: "Searching for camera_path in src",
      commandActions: [{ type: "search", query: "camera_path", path: "src", command: "rg -n camera_path src" }],
    },
    toolStatus: "running",
    toolStartedAtMs: 1_000,
  };
  const reply: NormalizedChatMessage = { id: "reply", type: "assistant", content: "Searching." };
  const candidate = projectChatTurnTail({
    activity: { kind: "working", phase: "work", label: "Working", genericWork: true, active: true },
    surfaceReady: true,
    rows: [{ msg: search }, { msg: reply }],
    runtimeState: { state: "loaded", active_turn_started_at_ms: 9_000 },
  });
  const view = stabilizeChatTurnTail(null, candidate, 11_000).shown!;
  await act(async () => root?.render(<><div data-chat-window-row="search-cmd" /><ChatLiveTail view={view} /></>));
  const tail = host.querySelector<HTMLElement>('[data-testid="chat-live-tail"]')!;
  expect(tail.querySelector('[role="status"]')?.textContent).toBe("Searching for camera_path in src");
  expect(tail.querySelector(".ct-chat-live-tail__text")?.textContent).toBe("Searching for camera_path in src");
  // Turn elapsed is 2s (< 3s threshold), so no time node is rendered yet
  expect(tail.querySelector(".ct-chat-live-tail__time")).toBeNull();
  expect(tail.textContent).not.toContain("WindowsApps");
});

it("keeps the fixed live-tail slot reserved when idle (including above a queue)", async () => {
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  await act(async () => root?.render(<ChatLiveTailSlot />));
  const slot = host.querySelector<HTMLElement>(".ct-chat-live-tail-slot");
  expect(slot).not.toBeNull();
  expect(slot?.getAttribute("data-has-tail")).toBeNull();
  expect(slot?.getAttribute("aria-hidden")).toBe("true");
  expect(slot?.querySelector('[data-testid="chat-live-tail"]')).toBeNull();
});

it("resets calm hold immediately when a hidden tab becomes active again while keeping holds inside a visible turn", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(5_000);
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const runningTool: NormalizedChatMessage = {
    id: "tool-1",
    type: "tool_call",
    content: "",
    toolId: "tool-1",
    toolKind: "read",
    toolName: "Read",
    toolInput: { file_path: "src/app.ts" },
    toolStatus: "running",
    toolStartedAtMs: 1_000,
  };
  const reply: NormalizedChatMessage = { id: "reply-1", type: "assistant", content: "Checking." };
  const toolCandidate = projectChatTurnTail({
    activity: { kind: "working", phase: "work", label: "Working", genericWork: true, active: true },
    surfaceReady: true,
    sessionKey: "tab-1",
    rows: [{ msg: runningTool }, { msg: reply }],
    runtimeState: { state: "loaded", active_turn_started_at_ms: 1_000 },
  })!;
  const thinkingCandidate = projectChatTurnTail({
    activity: { kind: "working", phase: "work", label: "Working", genericWork: true, active: true },
    surfaceReady: true,
    sessionKey: "tab-1",
    rows: [{ msg: reply }],
    runtimeState: { state: "loaded", active_turn_started_at_ms: 1_000 },
  })!;

  function Harness({ candidate, active }: { candidate: ChatTurnTailCandidate | null; active: boolean }) {
    const view = useStabilizedChatTurnTail(candidate, active);
    return <div data-testid="live-text">{view?.text ?? ""}</div>;
  }

  // Visible turn: hold last named action for 700 ms across a 200 ms gap
  await act(async () => root?.render(<Harness candidate={toolCandidate} active />));
  expect(host.querySelector('[data-testid="live-text"]')?.textContent).toBe("Reading app.ts");
  now.mockReturnValue(5_200);
  await act(async () => root?.render(<Harness candidate={thinkingCandidate} active />));
  expect(host.querySelector('[data-testid="live-text"]')?.textContent).toBe("Reading app.ts");

  // Hide the tab while showing toolCandidate, then reveal with thinkingCandidate within 200 ms: first paint shows Thinking
  now.mockReturnValue(6_000);
  await act(async () => root?.render(<Harness candidate={toolCandidate} active />));
  expect(host.querySelector('[data-testid="live-text"]')?.textContent).toBe("Reading app.ts");
  now.mockReturnValue(6_100);
  await act(async () => root?.render(<Harness candidate={toolCandidate} active={false} />));
  now.mockReturnValue(6_200);
  await act(async () => root?.render(<Harness candidate={thinkingCandidate} active />));
  expect(host.querySelector('[data-testid="live-text"]')?.textContent).toBe("Thinking");
  now.mockRestore();
});

it("keeps the same retained command row across running -> failed, avoids duplicate Running, and opens on the error tail", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(6_000);
  const mixedOutput = `${Array.from({ length: 125 }, (_, index) => `LINE-${String(index + 1).padStart(3, "0")} Сборка проверка 🌍 👩🏽‍💻 ${"diagnostic ".repeat(8).trim()}`).join("\n")}\nFATAL-SOL-MIXED: ошибка завершения 🚨`;
  const runningMessage: NormalizedChatMessage = {
    ...operation("running"),
    id: "retained-fail-mixed",
    toolId: "retained-fail-mixed",
    toolSummary: "fixture-command --redacted",
    toolDetail: "fixture-command --redacted",
    toolInput: { command: "fixture-command --redacted" },
    toolBackgroundTaskId: "term-ret-mixed",
    toolResult: "working one\nworking two",
  };
  const running = await renderOperation(runningMessage);
  const row = running.querySelector<HTMLElement>('[data-chat-window-row="retained-fail-mixed"]');
  const card = running.querySelector('[data-testid="chat-tool-call"]');
  const expand = running.querySelector<HTMLButtonElement>('button[aria-label="Show full command"]');
  expect(expand).not.toBeNull();
  await act(async () => expand?.click());
  expect(expand?.getAttribute("aria-expanded")).toBe("true");
  expect(running.querySelector('[role="timer"]')?.textContent).toBe("Running · 5s");
  expect(running.querySelector('[data-testid="toolcard-spinner"]')).toBeNull();
  expect(running.querySelector('[data-testid="toolcard-background"]')).not.toBeNull();
  expect(running.querySelector('[data-testid="toolcard-result"]')?.textContent).toContain("working two");
  expect(running.querySelector('[data-testid="tool-output-earlier-toggle"]')).toBeNull();

  const failedMessage: NormalizedChatMessage = {
    ...runningMessage,
    toolStatus: "failed",
    toolError: true,
    toolExitCode: 23,
    toolCompletedAtMs: 6_000,
    toolResult: mixedOutput,
  };
  const failed = await renderOperation(failedMessage);
  expect(failed.querySelector('[data-chat-window-row="retained-fail-mixed"]')).toBe(row);
  expect(failed.querySelector('[data-testid="chat-tool-call"]')).toBe(card);
  expect(failed.querySelector('button[aria-expanded="true"]')).toBe(expand);
  expect(failed.querySelector('[data-testid="toolcard-exit-code"]')?.textContent).toBe("failed · exit 23");
  expect(failed.querySelector('[role="timer"]')).toBeNull();
  expect(failed.querySelector('[data-testid="toolcard-spinner"]')).toBeNull();
  expect(failed.querySelector('[data-testid="toolcard-background"]')).toBeNull();

  const tailPre = failed.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
  const earlierToggle = failed.querySelector<HTMLButtonElement>('[data-testid="tool-output-earlier-toggle"]');
  expect(tailPre?.getAttribute("data-output-view")).toBe("tail");
  expect(tailPre?.textContent?.startsWith("LINE-")).toBe(true);
  expect(tailPre?.textContent).toContain("FATAL-SOL-MIXED: ошибка завершения 🚨");
  expect(tailPre?.textContent).not.toContain("LINE-001");
  expect(earlierToggle?.getAttribute("aria-expanded")).toBe("false");

  await act(async () => earlierToggle?.click());
  expect(failed.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre')?.getAttribute("data-output-view")).toBe("full");
  expect(failed.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre')?.textContent).toBe(mixedOutput);

  await act(async () => expand?.click());
  expect(expand?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => expand?.click());
  expect(expand?.getAttribute("aria-expanded")).toBe("true");
  const reopenedPre = failed.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
  expect(reopenedPre?.getAttribute("data-output-view")).toBe("tail");
  expect(reopenedPre?.textContent).toContain("FATAL-SOL-MIXED: ошибка завершения 🚨");
  expect(failed.querySelector('[data-testid="tool-output-earlier-toggle"]')?.getAttribute("aria-expanded")).toBe("false");
  clock.mockRestore();
});

it("surfaces a retained long ASCII failure tail and keeps retained successful commands unchanged", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(6_000);
  const asciiOutput = `HEAD-${"ASCII_DIAGNOSTIC_".repeat(700)}FATAL-SOL-ASCII`;
  const runningAscii: NormalizedChatMessage = {
    ...operation("running"),
    id: "retained-fail-ascii",
    toolId: "retained-fail-ascii",
    toolSummary: "fixture-command --ascii",
    toolDetail: "fixture-command --ascii",
    toolInput: { command: "fixture-command --ascii" },
  };
  await renderOperation(runningAscii);
  const failedAscii = await renderOperation({
    ...runningAscii,
    toolStatus: "failed",
    toolError: true,
    toolExitCode: 91,
    toolResult: asciiOutput,
  });
  const expandAscii = failedAscii.querySelector<HTMLButtonElement>('button[aria-label="Show full command"]');
  await act(async () => expandAscii?.click());
  const asciiPre = failedAscii.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre');
  const asciiToggle = failedAscii.querySelector<HTMLButtonElement>('[data-testid="tool-output-earlier-toggle"]');
  expect(asciiPre?.getAttribute("data-output-view")).toBe("tail");
  expect(asciiPre?.textContent?.startsWith("…")).toBe(true);
  expect(asciiPre?.textContent).toContain("FATAL-SOL-ASCII");
  expect(asciiPre?.textContent).not.toContain("HEAD-");
  expect(asciiToggle).not.toBeNull();
  await act(async () => asciiToggle?.click());
  expect(failedAscii.querySelector<HTMLElement>('[data-testid="toolcard-result"] pre')?.textContent).toBe(asciiOutput);

  await act(async () => root?.unmount());
  root = createRoot(host!);
  const runningOk: NormalizedChatMessage = {
    ...operation("running"),
    id: "retained-ok-long",
    toolId: "retained-ok-long",
    toolBackgroundTaskId: "term-ret-ok",
  };
  await renderOperation(runningOk);
  const completedOk = await renderOperation({
    ...runningOk,
    toolStatus: "completed",
    toolExitCode: 0,
    toolCompletedAtMs: 6_000,
    toolResult: asciiOutput,
  });
  const expandOk = completedOk.querySelector<HTMLButtonElement>('button[aria-label="Show full command"]');
  await act(async () => expandOk?.click());
  expect(completedOk.querySelector('[data-testid="tool-output-earlier-toggle"]')).toBeNull();
  expect(completedOk.querySelector('[data-testid="toolcard-background"]')).toBeNull();
  expect(completedOk.querySelector('[data-testid="toolcard-result"] pre')?.textContent).toBe(asciiOutput);
  clock.mockRestore();
});

it("formats the transient compaction minute clock in the live tail", () => {
  expect(liveCompactionLabel(1_000, 197_000)).toBe("Compacting the conversation, 3 min");
});
