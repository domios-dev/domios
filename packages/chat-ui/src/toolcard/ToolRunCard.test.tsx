import { MessageMarkerReason } from "../MessageMarker";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { reduceToolEvents, setLocaleRuntime, type LocaleDictionary, type NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "../MessageBubble";
import { ChatBlockHostProvider } from "../blocks/ChatBlockHost";
import { contrastRatio, DEFAULT_THEME, themeToCSS } from "../../../../src/lib/themeCss";
import type { ThemeConfig } from "../../../../src/lib/types";
import { ToolRunCard } from "./ToolRunCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function computerStep(
  session: string,
  index: number,
  actionSummary: string,
  options: { error?: boolean; interrupted?: boolean; running?: boolean; interactive?: NormalizedChatMessage["interactive"] } = {},
): NormalizedChatMessage[] {
  const toolId = `tu_${session}_${index}`;
  const call: NormalizedChatMessage = {
    id: `${session}-call-${index}`,
    sourceSessionId: session,
    type: "tool_call",
    content: "mcp__claude-in-chrome__computer",
    toolId,
    toolName: "mcp__claude-in-chrome__computer",
    toolKind: "generic",
    toolSummary: "mcp__claude-in-chrome__computer",
    toolDetail: "mcp__claude-in-chrome__computer",
    toolInput: { action: "left_click", action_summary: actionSummary },
    ...(options.interactive ? { interactive: options.interactive } : {}),
  };
  if (options.running) return [call];
  return [
    call,
    {
      id: `${session}-result-${index}`,
      sourceSessionId: session,
      type: "tool_result",
      content: "",
      toolId,
      toolResult: options.error ? `Error in step ${index}: element not found` : `OK step ${index}`,
      toolError: options.error ?? false,
      toolInterrupted: options.interrupted,
    },
  ];
}

function Timeline({ messages }: { messages: NormalizedChatMessage[] }) {
  return (
    <ChatBlockHostProvider
      value={{
        renderMenu: ({ items, marker }) => (
          <><MessageMarkerReason marker={marker} />
            {items.map((item) => (
              <button key={item.label} type="button" onClick={item.onSelect}>
                {item.label}
              </button>
            ))}
          </>
        ),
      }}
    >
      {reduceToolEvents(messages).map((item) => {
        const message = item.kind === "message" ? item.message : item.event.message;
        return (
          <MessageBubble
            key={item.kind === "message" ? `m:${message.id}` : `t:${item.event.id}`}
            message={message}
            item={item.kind === "tool" ? item : undefined}
          />
        );
      })}
    </ChatBlockHostProvider>
  );
}

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(async () => {
  setLocaleRuntime("en");
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function renderTimeline(messages: NormalizedChatMessage[]): Promise<HTMLElement> {
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root?.render(<Timeline messages={messages} />));
  return host;
}

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

describe("ToolRunCard UI behaviour", () => {
  it("collapses repeated tool calls into '<tool> × N' and expands/collapses via its accessible name", async () => {
    const s = "expand-collapse";
    const messages = [
      ...computerStep(s, 1, "Open analytics funnel"),
      ...computerStep(s, 2, "Select pricing_viewed"),
      ...computerStep(s, 3, "Save changes"),
    ];
    const view = await renderTimeline(messages);

    const run = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]');
    expect(run).not.toBeNull();
    expect(run?.dataset.expanded).toBe("false");
    expect(run?.querySelector('[data-testid="chat-tool-run-title"]')?.textContent).toBe("mcp__claude-in-chrome__computer");

    const toggle = run?.querySelector<HTMLButtonElement>('button[aria-label="Expand mcp__claude-in-chrome__computer × 3"]');
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(run?.querySelector('[data-testid="chat-tool-run-list"]')).toBeNull();

    await click(toggle);
    expect(run?.dataset.expanded).toBe("true");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.getAttribute("aria-label")).toBe("Collapse mcp__claude-in-chrome__computer × 3");

    const summaries = [...(run?.querySelectorAll('[data-testid="chat-tool-run-member-summary"]') ?? [])].map((n) => n.textContent);
    expect(summaries).toEqual(["Open analytics funnel", "Select pricing_viewed", "Save changes"]);

    await click(run?.querySelector('button[aria-label="Show Select pricing_viewed"]'));
    expect(run?.querySelector('[data-testid="chat-tool-call"]')?.textContent).toContain("OK step 2");

    await click(run?.querySelector('button[aria-label="Collapse mcp__claude-in-chrome__computer × 3"]'));
    expect(run?.dataset.expanded).toBe("false");
    expect(run?.querySelector('[data-testid="chat-tool-run-list"]')).toBeNull();
  });

  it("shows live running state and keeps expanded state across streaming appends", async () => {
    const s = "live-streaming";
    const initial = [
      ...computerStep(s, 1, "Open page"),
      ...computerStep(s, 2, "Click button", { running: true }),
    ];
    const view = await renderTimeline(initial);
    const run = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]');
    expect(run?.dataset.toolStatus).toBe("pending");
    expect(run?.querySelector('[data-testid="chat-tool-run-running"]')).toBeNull();

    await click(run?.querySelector('[data-testid="chat-tool-run-toggle"]'));
    expect(run?.dataset.expanded).toBe("true");

    await renderTimeline([
      ...computerStep(s, 1, "Open page"),
      ...computerStep(s, 2, "Click button"),
      ...computerStep(s, 3, "Verify toast", { running: true }),
    ]);
    const updated = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]');
    expect(updated?.dataset.expanded).toBe("true");
    expect(updated?.querySelector('[data-testid="chat-tool-run-title"]')?.textContent).toBe("mcp__claude-in-chrome__computer");
    expect(updated?.dataset.toolStatus).toBe("pending");
  });

  it("keeps an errored call inside its collapsed group and counts it in the header", async () => {
    const s = "error-visible";
    const messages = [
      ...computerStep(s, 1, "Click Add step"),
      ...computerStep(s, 2, "Rename checkout step", { error: true }),
      ...computerStep(s, 3, "Cancel modal"),
    ];
    const view = await renderTimeline(messages);
    const run = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]');
    expect(run?.dataset.expanded).toBe("false");
    expect(run?.querySelector('[data-testid="chat-tool-run-failures"]')?.textContent).toContain("1 failed");
    expect(run?.dataset.toolStatus).toBe("error");
    expect(run?.querySelector('[data-testid="chat-tool-run-status"]')?.getAttribute("aria-label")).toBe("Done, 1 failed");
    expect(run?.querySelector('[data-testid="chat-tool-run-error-member"]')).toBeNull();
    await renderTimeline([
      ...computerStep(s, 1, "Click Add step"),
      ...computerStep(s, 2, "Rename checkout step", { error: true }),
      ...computerStep(s, 3, "Cancel modal", { error: true }),
    ]);
    expect(run?.dataset.toolStatus).toBe("error");
    expect(run?.querySelector('[data-testid="chat-tool-run-status"]')?.getAttribute("aria-label")).toBe("Done, 2 failed");
  });

  it("never hides a tool call with a pending prompt inside a collapsed group", async () => {
    const s = "pending-prompt";
    const messages = [
      ...computerStep(s, 1, "Open form"),
      ...computerStep(s, 2, "Fill fields"),
      ...computerStep(s, 3, "Confirm submission", {
        running: true,
        interactive: [
          {
            type: "question",
            id: "tu_pending_prompt_3-0",
            toolUseId: `tu_${s}_3`,
            prompt: "Submit form?",
            options: [{ label: "Yes" }, { label: "No" }],
            multiSelect: false,
          },
        ],
      }),
    ];
    const view = await renderTimeline(messages);
    expect(view.querySelectorAll('[data-testid="chat-tool-run"]')).toHaveLength(1);
    expect(view.querySelector('[data-testid="chat-tool-run-title"]')?.textContent).toBe("mcp__claude-in-chrome__computer");
    expect(view.querySelectorAll('[data-testid="chat-tool-call"]')).toHaveLength(1);
  });

  for (const earlier of ["interrupted", "unresolved"] as const) {
    it(`keeps an earlier ${earlier} result visible after a later success`, async () => {
      const session = `earlier-${earlier}`;
      const first = earlier === "interrupted"
        ? computerStep(session, 1, "Earlier action", { interrupted: true })
        : computerStep(session, 1, "Earlier action", { running: true });
      const view = await renderTimeline([
        ...first,
        ...computerStep(session, 2, "Later success"),
        { id: `${session}-next-turn`, type: "user", sourceSessionId: session, seq: 10, content: "Next turn" },
      ]);
      const run = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]');
      expect(run?.dataset.toolStatus).toBe(earlier);
      const status = run?.querySelector('[data-testid="chat-tool-run-status"]');
      expect(status?.getAttribute("aria-label")).toBe(earlier === "unresolved" ? "no result" : "interrupted");
      expect(run?.querySelector('button[aria-label*="Actions"]') ?? run?.querySelector("[data-testid=chat-tool-run-toggle]")).not.toBeNull();
    });
  }

  it("keeps a completed member with an explicit error marked as failed", async () => {
    const [item] = reduceToolEvents([
      ...computerStep("contradictory", 1, "Failed action", { error: true }),
      ...computerStep("contradictory", 2, "Later success"),
    ]);
    if (item.kind !== "tool" || !item.event.toolRun) throw new Error("expected a run");
    const event = { ...item.event, toolRun: { ...item.event.toolRun, members: item.event.toolRun.members.map((member, index) => index > 0 ? member : {
      ...member, status: "success" as const, error: undefined, message: { ...member.message, toolError: true, toolStatus: "completed" as const },
    }) } };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(<ToolRunCard event={event} expanded onToggle={() => {}} renderAction={() => null} />));
    const member = host.querySelector('[data-testid="chat-tool-run-member"]');
    expect(member?.getAttribute("data-member-status")).toBe("error");
    expect(member?.querySelector("button")?.getAttribute("aria-description")).toBe("error");
    expect(member?.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain("error");
    expect(member?.textContent).not.toContain("completed");
  });

  for (const [locale, count, heading, description] of [
    ["en", 4, "4 commands", undefined],
    ["ru", 2, "2 команды", "Check the worktree"],
    ["ru", 4, "4 команды", undefined],
    ["ru", 5, "5 команд", undefined],
    ["ru", 21, "21 команда", undefined],
  ] as const) {
    it(`names ${count} command calls in ${locale} and previews the first subject without hiding failure`, async () => {
      setLocaleRuntime(locale, locale === "ru"
        ? JSON.parse(readFileSync(resolve(process.cwd(), "src/i18n/locales/ru.json"), "utf8")) as LocaleDictionary : null);
      const messages = Array.from({ length: count }, (_, index) => computerStep(`commands-${locale}-${count}`, index + 1, "", { error: index === 1 }))
        .flat().map((message): NormalizedChatMessage => message.type !== "tool_call" ? message : {
          ...message, toolName: "Bash", toolKind: "command", toolSummary: "git status --short", toolDetail: "git status --short",
          toolInput: { command: "git status --short" }, toolDescription: description,
        });
      const view = await renderTimeline(messages);
      const run = view.querySelector<HTMLElement>('[data-testid="chat-tool-run"]')!;
      expect(run.getAttribute("aria-label")).toBe(heading);
      expect(run.querySelector('[data-testid="chat-tool-run-title"]')?.textContent).toBe(description ?? "git status --short");
      expect(run.querySelector('[data-testid="chat-tool-run-failures"]')?.textContent).toContain("1");
      expect(run.dataset.toolStatus).toBe("error");
      const toggle = run.querySelector<HTMLButtonElement>('[data-testid="chat-tool-run-toggle"]')!;
      expect(toggle.getAttribute("aria-label")).toContain(heading);
      await click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(run.querySelector('[data-testid="chat-tool-run-title"]')?.textContent).toBe(description ?? "git status --short");
      expect(run.querySelectorAll('[data-testid="chat-tool-run-member"]')).toHaveLength(count);
      await click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(run.querySelector('[data-testid="chat-tool-run-title"]')?.textContent).toBe(description ?? "git status --short");
    });
  }

  it("preserves readable theme tokens across dark and light themes", () => {
    const readTheme = (name: string): ThemeConfig => Object.fromEntries(
      [...readFileSync(resolve(process.cwd(), `src-tauri/themes/${name}.toml`), "utf8").matchAll(/^(\w+) = "([^"]+)"/gm)]
        .map((match) => [match[1], match[2]]),
    ) as unknown as ThemeConfig;
    const required = ["--ct-fg", "--ct-muted-fg", "--ct-surface", "--ct-border", "--ct-accent", "--ct-red", "--ct-yellow"];
    for (const theme of [DEFAULT_THEME, readTheme("github-light")]) {
      const vars = themeToCSS(theme);
      for (const token of required) expect(token in vars).toBe(true);
      expect(contrastRatio(vars["--ct-fg"], vars["--ct-bg"])).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(vars["--ct-red"], vars["--ct-bg"])).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(vars["--ct-yellow"], vars["--ct-bg"])).toBeGreaterThanOrEqual(4.5);
    }
  });
});
