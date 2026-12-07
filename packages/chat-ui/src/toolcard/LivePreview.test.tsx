import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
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
  await act(async () => root?.render(<>{reduceToolEvents(messages).map((item) => {
    const message = item.kind === "message" ? item.message : item.event.message;
    return <MessageBubble key={message.id} message={message} item={item.kind === "tool" ? item : undefined} />;
  })}</>));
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
  it("marks a running edit live and shows its growing diff, newest line last", async () => {
    const view = await render([edit("running")]);
    const card = view.querySelector<HTMLElement>('[data-testid="chat-tool-call"]');
    expect(card?.dataset.live).toBe("true");
    const lines = [...view.querySelectorAll('[data-testid="chat-live-preview"] > div')].map((n) => n.textContent);
    expect(lines).toEqual(["- const a = 1;", "+ const a = 2;", "+ const b = 3;"]);
  });

  it("holds the diff preview at four lines from its first line, so the chat below never moves while it streams", async () => {
    const big: NormalizedChatMessage = { ...edit("running"), toolEdits: [{ path: "src/a.ts", old: ["a", "b", "c"].join("\n"), new: ["d", "e", "f"].join("\n") }] };
    let view = await render([{ ...big, toolEdits: [{ path: "src/a.ts", old: "", new: "x" }] }]);
    let strip = view.querySelector<HTMLElement>('[data-testid="chat-live-preview"]');
    expect(strip?.querySelectorAll(":scope > div").length).toBe(1);
    expect(strip?.style.height).toBe("64px");
    view = await render([big]);
    strip = view.querySelector<HTMLElement>('[data-testid="chat-live-preview"]');
    expect(strip?.querySelectorAll(":scope > div").length).toBe(4);
    expect(strip?.style.height).toBe("64px");
    view = await render([{ ...big, toolEdits: [{ path: "src/a.ts", old: "", new: "x" }] }]);
    strip = view.querySelector<HTMLElement>('[data-testid="chat-live-preview"]');
    expect(strip?.querySelectorAll(":scope > div").length).toBe(1);
    expect(strip?.style.height).toBe("64px");
  });

  it("reads the changed lines of unified hunks when the runtime sends a file diff instead of old/new text", async () => {
    const view = await render([{ id: "patch-1", type: "tool_call", content: "edit_file", toolId: "tu-patch", toolName: "edit_file", toolKind: "edit", toolStatus: "running",
      fileDiffs: [{ path: "src/a.ts", additions: 1, deletions: 1, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" keep", "-const a = 1;", "+const a = 2;"] }] }] }]);
    const lines = [...view.querySelectorAll('[data-testid="chat-live-preview"] > div')].map((n) => n.textContent);
    expect(lines).toEqual(["- const a = 1;", "+ const a = 2;"]);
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
    view = await render([step(1), done("tu-1"), step(2), done("tu-2"), step(3), done("tu-3")]);
    expect(view.querySelector('[data-testid="chat-tool-run-now"]')).toBeNull();
    expect(view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]')?.dataset.live).toBeUndefined();
  });
});
