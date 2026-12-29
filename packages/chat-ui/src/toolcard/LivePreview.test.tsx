import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatBlockHostProvider } from "../blocks/ChatBlockHost";
import { MessageMarkerReason } from "../MessageMarker";
import { MessageBubble } from "../MessageBubble";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(messages: NormalizedChatMessage[]): Promise<HTMLElement> {
  if (!host) { host = document.createElement("div"); document.body.append(host); root = createRoot(host); }
  await act(async () => root?.render(<ChatBlockHostProvider value={{ renderMenu: ({ marker, items }) => <><MessageMarkerReason marker={marker} />{items.map(item => <button key={item.label} onClick={item.onSelect}>{item.label}</button>)}</> }}><>{reduceToolEvents(messages).map((item) => {
    const message = item.kind === "message" ? item.message : item.event.message;
    return <MessageBubble key={message.id} message={message} item={item.kind === "tool" ? item : undefined} />;
  })}</></ChatBlockHostProvider>));
  return host;
}

// Runtime adapters move a call's own toolStatus from "running" to "completed" when it ends.
const edit = (status?: "running" | "completed"): NormalizedChatMessage => ({
  id: "edit-1", type: "tool_call", content: "Edit", toolId: "tu-edit", toolName: "Edit", toolKind: "edit",
  toolEdits: [{ path: "src/a.ts", old: "const a = 1;", new: "const a = 2;\nconst b = 3;" }],
  ...(status ? { toolStatus: status } : {}),
});
const done = (toolId: string): NormalizedChatMessage => ({ id: `${toolId}-r`, type: "tool_result", content: "", toolId, toolResult: "ok" });
const step = (i: number, running = false): NormalizedChatMessage => ({
  id: `call-${i}`, sourceSessionId: "s", type: "tool_call", content: "browser", toolId: `tu-${i}`, toolName: "browser", toolKind: "generic",
  toolInput: { action: "click", action_summary: `Click ${i}` }, toolStatus: running ? "running" : "completed",
});

describe("live work on running tool calls", () => {
  it("marks a running edit live and shows its newest changed line inside the header, not under it", async () => {
    const view = await render([edit("running")]);
    const card = view.querySelector<HTMLElement>('[data-testid="chat-tool-call"]');
    expect(card?.dataset.live).toBe("true");
    const line = view.querySelector<HTMLElement>('[data-testid="chat-live-preview"]');
    expect(line?.textContent).toBe("+ const b = 3;");
    expect(line?.dataset.mark).toBe("+");
    expect(line?.closest(".ct-card__header")).not.toBeNull();
  });

  it("replaces its one line as the diff streams, never adding rows", async () => {
    const big: NormalizedChatMessage = { ...edit("running"), toolEdits: [{ path: "src/a.ts", old: "a\nb\nc", new: "d\ne\nf" }] };
    for (const message of [{ ...big, toolEdits: [{ path: "src/a.ts", old: "", new: "x" }] }, big]) {
      const view = await render([message]);
      expect(view.querySelectorAll('[data-testid="chat-live-preview"]').length).toBe(1);
      expect(view.querySelector('[data-testid="chat-live-preview"]')?.textContent).toBe(message === big ? "+ f" : "+ x");
    }
  });

  it("reads the newest changed line of unified hunks when the runtime sends a file diff instead of old/new text", async () => {
    const view = await render([{ id: "patch-1", type: "tool_call", content: "edit_file", toolId: "tu-patch", toolName: "edit_file", toolKind: "edit", toolStatus: "running",
      fileDiffs: [{ path: "src/a.ts", additions: 1, deletions: 1, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" keep", "-const a = 1;", "+const a = 2;"] }] }] }]);
    const line = view.querySelector('[data-testid="chat-live-preview"]');
    expect(line?.textContent).toBe("+ const a = 2;");
    expect(line?.closest('[role="note"]')).not.toBeNull();
  });

  it("reads the line being written from the raw argument text while a write streams without input or diff", async () => {
    const streaming = (args: string): NormalizedChatMessage => ({
      id: "write-1", type: "tool_call", content: args, toolId: "tu-write", toolName: "write_file", toolKind: "edit", toolStatus: "running",
    });
    let view = await render([streaming('{"path":"src/a.ts","content":"const a = 1;\\nconst b')]);
    expect(view.querySelector<HTMLElement>('[data-testid="chat-tool-call"]')?.dataset.live).toBe("true");
    let line = view.querySelector<HTMLElement>('[data-testid="chat-live-preview"]');
    expect(line?.textContent).toBe("+ const b");
    expect(line?.closest(".ct-card__header")).not.toBeNull();
    view = await render([streaming('{"path":"src/a.ts","content":"const a = 1;\\nconst b = \\"привет 😀\\";\\n')]);
    line = view.querySelector<HTMLElement>('[data-testid="chat-live-preview"]');
    expect(line?.textContent).toBe('+ const b = "привет 😀";');
    expect(line?.dataset.mark).toBe("+");
  });

  it("prefers the settled input over the raw argument text", async () => {
    const view = await render([{ id: "write-2", type: "tool_call", content: '{"content":"streamed"}', toolId: "tu-write-2", toolName: "write_file", toolKind: "edit",
      toolStatus: "running", toolInput: { content: "settled" } }]);
    expect(view.querySelector('[data-testid="chat-live-preview"]')).toBeNull();
  });

  it("is not live once the call finished, nor while it only waits (not running)", async () => {
    let view = await render([edit("completed"), done("tu-edit")]);
    expect(view.querySelector<HTMLElement>('[data-testid="chat-tool-call"]')?.dataset.live).toBeUndefined();
    expect(view.querySelector('[data-testid="chat-live-preview"]')).toBeNull();
    view = await render([{ ...edit(), id: "edit-2", toolId: "tu-edit-2" }]);
    expect(view.querySelector('[data-testid="chat-live-preview"]')).toBeNull();
  });

  it("a collapsed group names the call running now and drops it when the group finishes", async () => {
    let view = await render([step(1), done("tu-1"), step(2), done("tu-2"), step(3, true)]);
    const run = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]');
    expect(run?.dataset.live).toBe("true");
    expect(view.querySelector('[data-testid="chat-tool-run-now"]')?.textContent).toContain("#3 Click 3");
    expect(view.querySelector('[data-testid="chat-tool-run-now"]')?.closest('[role="note"]')).not.toBeNull();
    view = await render([step(1), done("tu-1"), step(2), done("tu-2"), step(3), done("tu-3")]);
    expect(view.querySelector('[data-testid="chat-tool-run-now"]')).toBeNull();
    expect(view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]')?.dataset.live).toBeUndefined();
  });

  it("shows a pending question and its options without running tool indicators", async () => {
    const starting: NormalizedChatMessage = {
      id: "ask-start", type: "tool_call", content: "", toolId: "tu-ask-1", toolName: "AskUserQuestion",
      toolKind: "generic", toolStatus: "running", toolInput: {},
    };
    let view = await render([starting]);
    expect(view.textContent).toContain("Question");
    expect(view.textContent).not.toContain('{"questions"');

    const asking: NormalizedChatMessage = {
      id: "ask-live", type: "tool_call", content: "", toolId: "tu-ask-2", toolName: "AskUserQuestion",
      toolKind: "generic", toolStatus: "running", toolStartedAtMs: 1,
      toolInput: { questions: [{ header: "Color", question: "Pick a color?", multiSelect: false, options: [{ label: "Red" }] }] },
    };
    view = await render([asking]);
    const header = view.querySelector(".ct-card__header")?.textContent ?? "";
    expect(header).toContain("Question");
    expect(header).not.toContain("Asking a question");
    expect(header).not.toContain('{"questions"');
    expect(header).toContain("Pick a color?");
    expect(view.textContent).toContain("Needs your answer");
    expect(view.querySelector('[data-testid="toolcard-summary"]')?.getAttribute("title")).toBe("Pick a color?");
    expect(view.querySelector('[data-testid="toolcard-status"]')?.getAttribute("aria-label")).not.toBe("running");
    expect(view.querySelector('.ct-motion-spinner, [role="timer"]')).toBeNull();
    expect(view.querySelector('[data-live="true"]')).toBeNull();
    await act(async () => view.querySelector<HTMLButtonElement>('button[aria-label="Expand tool details"]')?.click());
    expect(view.querySelector('[data-testid="toolcard-question"]')?.textContent).toContain("Pick a color?");
    expect(view.querySelector('[data-testid="toolcard-question"]')?.textContent).toContain("Red");
    expect(view.querySelector(".ct-card__header")?.textContent).toContain("Question");
    expect(view.querySelector(".ct-card__header")?.textContent).toContain("Pick a color?");
    expect(view.querySelector('[data-testid="toolcard-question"]')?.textContent?.match(/Pick a color\?/g)).toHaveLength(1);
    expect(view.querySelector('.ct-motion-spinner, [role="timer"], [data-testid="toolcard-outcome-facts"]')).toBeNull();
    await act(async () => view.querySelector<HTMLButtonElement>('button[aria-label="Collapse tool details"]')?.click());
    expect(view.querySelector(".ct-card__header")?.textContent).toContain("Pick a color?");
    expect(view.querySelector('[data-testid="toolcard-question"]')).toBeNull();
  });

  it("shows 'Waiting for your decision on the plan' instead of raw JSON for ExitPlanMode", async () => {
    const waiting: NormalizedChatMessage = {
      id: "plan-live", type: "tool_call", content: "", toolId: "tu-plan-1", toolName: "ExitPlanMode",
      toolKind: "generic", toolStatus: "running",
      toolInput: { plan: "## Context\nKeep the wake path clean." },
    };
    let view = await render([waiting]);
    let header = view.querySelector(".ct-card__header")?.textContent ?? "";
    expect(header).toContain("Waiting for your decision on the plan");
    expect(header).not.toContain('{"plan"');

    const starting: NormalizedChatMessage = {
      id: "plan-start", type: "tool_call", content: "", toolId: "tu-plan-2", toolName: "ExitPlanMode",
      toolKind: "generic", toolStatus: "running", toolInput: {},
    };
    view = await render([starting]);
    header = view.querySelector(".ct-card__header")?.textContent ?? "";
    expect(header).toContain("Waiting for your decision on the plan");
    expect(header).not.toContain("{");
  });

  it("shows only a plain short argument or nothing in the live line for generic tools, never raw JSON", async () => {
    const structured: NormalizedChatMessage = {
      id: "gen-json", type: "tool_call", content: "", toolId: "tu-gen-1", toolName: "custom_tool",
      toolKind: "generic", toolStatus: "running",
      toolInput: { config: { retries: 3 }, items: ["a", "b"] },
    };
    let view = await render([structured]);
    expect(view.querySelector('[data-testid="chat-live-preview"]')).toBeNull();
    expect(view.textContent).not.toContain('{"config"');

    const rawStringJson: NormalizedChatMessage = {
      id: "gen-raw-json", type: "tool_call", content: "", toolId: "tu-gen-2", toolName: "custom_tool",
      toolKind: "generic", toolStatus: "running",
      toolInput: '{"plan":"## Context"}' as unknown as Record<string, unknown>,
    };
    view = await render([rawStringJson]);
    expect(view.querySelector('[data-testid="chat-live-preview"]')).toBeNull();

    for (const [id, toolInput, expected] of [
      ["gen-path", { path: "src/app.ts", nested: { ok: true } }, "src/app.ts"],
      ["gen-cmd", { command: "npm test" }, "npm test"],
      ["gen-query", { query: "wake_tab" }, "wake_tab"],
    ] as const) {
      view = await render([{
        id, type: "tool_call", content: "", toolId: `tu-${id}`, toolName: "custom_tool",
        toolKind: "generic", toolStatus: "running", toolInput: { ...toolInput },
      }]);
      expect(view.querySelector('[data-testid="chat-live-preview"]')?.textContent).toBe(expected);
    }
  });
});
