import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MessageBubble } from "@codeterm/chat-ui";
import { ChatBlockHostProvider } from "../../../packages/chat-ui/src/blocks/ChatBlockHost";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatWindowRow } from "./ChatWindowRow";
import { chatLiveOperationLabel } from "./chatTranscriptActivity";
import { ChatLiveTail } from "./ChatLiveTail";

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

it("echoes a buried running call at the tail with its summary, elapsed time and a way back to its card", async () => {
  vi.spyOn(Date, "now").mockReturnValue(161_000);
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const timer: NormalizedChatMessage = { id: "timer", type: "tool_call", content: "", toolKind: "generic", toolTitle: "Run schedule",
    toolStatus: "running", toolStartedAtMs: 1_000, toolInput: { DurationSeconds: 240, toolSummary: "Check ubunta after reboot" } };
  await act(async () => root?.render(<><div data-chat-window-row="timer" /><ChatLiveTail message={timer} /></>));
  const tail = host.querySelector<HTMLElement>('[data-testid="chat-live-tail"]')!;
  expect(tail.getAttribute("data-live")).toBe("true");
  expect(tail.getAttribute("aria-label")).toBe("Still running Run schedule");
  expect(tail.textContent).toContain("Check ubunta after reboot");
  expect(tail.textContent).toContain("2m 40s");
  const card = host.querySelector<HTMLElement>('[data-chat-window-row="timer"]')!;
  card.scrollIntoView = vi.fn();
  await act(async () => tail.querySelector<HTMLButtonElement>('button[aria-label="Show the running call"]')!.click());
  expect(card.scrollIntoView).toHaveBeenCalledOnce();
});

it("shows the running action instead of a wrapped WindowsApps shell path in the live tail", async () => {
  vi.spyOn(Date, "now").mockReturnValue(266_000);
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  const pwsh = '"C:\\\\Users\\\\User\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe"';
  const rawCommand = `${pwsh} -Command 'Set-Location C:/Developer/blender-agent-layer;$pad='"'C:/Users/User/.domios/pad'"'; $token="ghp_secret1234567890abcdef"; python scripts/render_valley.py --samples 64'`;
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
  await act(async () => root?.render(<><div data-chat-window-row="wrapped-cmd" /><ChatLiveTail message={wrapped} /></>));
  const tail = host.querySelector<HTMLElement>('[data-testid="chat-live-tail"]')!;
  expect(tail.getAttribute("role")).toBe("status");
  expect(tail.getAttribute("aria-label")).toBe("Still running render_valley.py");
  expect(tail.querySelector(".ct-chat-live-tail__label")?.textContent).toBe("Running render_valley.py");
  expect(tail.querySelector(".ct-live-line")).toBeNull();
  expect(tail.textContent).toContain("4m 25s");
  expect(tail.textContent).not.toContain("WindowsApps");
  expect(tail.textContent).not.toContain("pwsh.exe");
  expect(tail.textContent).not.toContain("Set-Location");
  expect(tail.textContent).not.toContain("$pad");
  expect(tail.textContent).not.toContain("ghp_secret");
  expect(wrapped.toolDetail).toBe(rawCommand);
  const card = host.querySelector<HTMLElement>('[data-chat-window-row="wrapped-cmd"]')!;
  card.scrollIntoView = vi.fn();
  await act(async () => tail.querySelector<HTMLButtonElement>('button[aria-label="Show the running call"]')!.click());
  expect(card.scrollIntoView).toHaveBeenCalledOnce();
});

it("prefers structured command actions and avoids duplicate summaries in the live tail", async () => {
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
  await act(async () => root?.render(<><div data-chat-window-row="search-cmd" /><ChatLiveTail message={search} /></>));
  const tail = host.querySelector<HTMLElement>('[data-testid="chat-live-tail"]')!;
  expect(tail.getAttribute("aria-label")).toBe("Still searching for camera_path in src");
  expect(tail.querySelector(".ct-chat-live-tail__label")?.textContent).toBe("Searching for camera_path in src");
  expect(tail.querySelector(".ct-live-line")).toBeNull();
  expect(tail.textContent).toContain("10s");
  expect(tail.textContent).not.toContain("WindowsApps");
});
