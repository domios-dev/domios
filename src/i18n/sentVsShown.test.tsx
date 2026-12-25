import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBlockHostProvider, ChatBlockMessageProvider } from "@codeterm/chat-ui";
import { ChoiceBlock } from "../../packages/chat-ui/src/blocks/ChoiceBlock";
import { AskButton, GuideAskProvider } from "../help/AskButton";
import { composeSelectionAsk } from "../components/shared/SelectionAsk";
import { ChatAskCard } from "../components/Notifications/ChatAskCard";
import { LiquidFlip } from "../components/shared/LiquidToggle";
import { ComposerStopButton } from "../components/Terminal/ComposerStopButton";
import { ComposerQueueTray } from "../components/Terminal/ComposerQueueTray";
import { PromptSuggestionOverlay } from "../components/Terminal/PromptSuggestionOverlay";
import { MEMORY_KIND_LABELS, memoryKindLabel } from "../components/MemoryPanel/MemoryListTab";
import { hunkReference } from "../components/Terminal/changesViewModel";
import { clipboardFileName } from "../components/Terminal/composerTransferModel";
import type { TransientChatMount } from "../components/Terminal/transientTabChat";
import type { Notification } from "../lib/types";
import { DEFAULT_LOCALE, setLocaleRuntime, t, type LocaleDictionary } from "./index";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RU_JSON_PATH = path.resolve(__dirname, "./locales/ru.json");
const ruDict = JSON.parse(readFileSync(RU_JSON_PATH, "utf8")) as LocaleDictionary;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  setLocaleRuntime("ru", ruDict);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  setLocaleRuntime(DEFAULT_LOCALE, null);
});

describe("Property 2 & 3: shown UI translates in Russian while user data and sent payloads stay English", () => {
  it("AskButton translates displayed chrome while keeping the prompt sent to General Agent strictly English", () => {
    let mountedRequest: TransientChatMount | null = null;
    const rawQuestion = "How do I connect a mesh peer?";
    const rawLabel = "Ask the General Agent: Connect a mesh peer";

    // Add translation for the suggestion to prove display translates while sent prompt stays raw English.
    setLocaleRuntime("ru", {
      strings: {
        ...ruDict.strings,
        [rawLabel]: "Спросить главного агента: подключить компьютер",
        "Connect a mesh peer": "Подключить компьютер в сеть",
      },
      plurals: ruDict.plurals,
    });

    act(() => {
      root.render(
        <GuideAskProvider
          expandedId={null}
          onToggle={() => {}}
          onClose={() => {}}
          chat={{
            tabId: "main",
            open: () => {},
            mount: (portal) => { if (portal) mountedRequest = portal; },
          }}
        >
          <AskButton label={rawLabel} question={rawQuestion} />
        </GuideAskProvider>,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>('[data-testid="help-ask"]');
    expect(btn).not.toBeNull();
    // Displayed UI is Russian
    expect(btn!.textContent).toContain("Спросить главного агента");
    expect(btn!.textContent).toContain("Подключить компьютер в сеть");
    expect(btn!.getAttribute("aria-label")).toBe("Спросить главного агента: подключить компьютер");

    // Re-render with expanded popover mounting chat target after click
    let expandedId: string | null = null;
    const renderWithState = () => {
      act(() => {
        root.render(
          <GuideAskProvider
            expandedId={expandedId}
            onToggle={(id) => { expandedId = expandedId === id ? null : id; }}
            onClose={() => { expandedId = null; }}
            chat={{
              tabId: "main",
              open: () => {},
              mount: (portal) => { if (portal) mountedRequest = portal; },
            }}
          >
            <AskButton label={rawLabel} question={rawQuestion} />
          </GuideAskProvider>,
        );
      });
    };
    renderWithState();
    act(() => { container.querySelector<HTMLButtonElement>('[data-testid="help-ask"]')!.click(); });
    renderWithState();

    expect(mountedRequest).not.toBeNull();
    const sentPrompt = mountedRequest!.request.prompt;
    expect(sentPrompt).toContain(rawQuestion);
    expect(sentPrompt).toContain("Connect a mesh peer");
    expect(sentPrompt).not.toContain("Подключить компьютер в сеть");
  });

  it("ChoiceBlock keeps agent-authored option labels verbatim and sends the exact raw option string", async () => {
    const choose = vi.fn(async () => true);
    const options = ["Memory", "Settings", "Open"];

    const openChoiceState = { reply: null };
    act(() => {
      root.render(
        <ChatBlockHostProvider
          value={{
            choice: {
              binding: {
                read: () => openChoiceState,
                subscribe: () => () => {},
                refresh: () => {},
              },
              choose,
            },
          }}
        >
          <ChatBlockMessageProvider messageId="msg-1">
            <ChoiceBlock options={options} source="<ds-choice />" />
          </ChatBlockMessageProvider>
        </ChatBlockHostProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-choice-option]"));
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Memory", "Settings", "Open"]);

    await act(async () => {
      buttons[0]!.click();
    });
    expect(choose).toHaveBeenCalledWith("msg-1", "Memory");
  });

  it("ChatAskCard keeps agent notification title/body/choice labels untouched and sends the exact raw choice", () => {
    const onAnswer = vi.fn();
    const notification: Notification = {
      id: "notif-1",
      tab_id: "tab-1",
      workspace_id: null,
      title: "Memory",
      body: "Settings changed",
      severity: "Info",
      level: "action_needed",
      timestamp: Date.now(),
      read: false,
      actions: [
        { type: "answer", label: "Open" },
        { type: "answer", label: "Cancel" },
      ],
    };

    act(() => {
      root.render(<ChatAskCard notification={notification} onAnswer={onAnswer} />);
    });

    expect(container.textContent).toContain("Memory");
    expect(container.textContent).toContain("Settings changed");
    const openBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Open");
    expect(openBtn).toBeDefined();
    act(() => { openBtn!.click(); });
    expect(onAnswer).toHaveBeenCalledWith("notif-1", "Open");
  });

  it("PromptSuggestionOverlay translates button chrome while keeping the provider draft verbatim", () => {
    const onAccept = vi.fn();
    act(() => {
      root.render(
        <PromptSuggestionOverlay
          turnKey="turn-1"
          firstLine="Memory"
          fullText="Memory"
          descriptionId="desc-1"
          coarsePointer={true}
          onAccept={onAccept}
        />,
      );
    });

    expect(container.querySelector('[data-testid="prompt-suggestion-text"]')?.textContent).toBe("Memory");
    const acceptBtn = container.querySelector<HTMLButtonElement>('[data-testid="prompt-suggestion-accept"]');
    expect(acceptBtn?.getAttribute("aria-label")).toBe("Применить подсказку");
    expect(acceptBtn?.textContent?.trim()).toBe("Использовать");
  });

  it("ComposerStopButton and ComposerQueueTray translate UI chrome with Russian plurals while preserving user message text", () => {
    act(() => {
      root.render(
        <>
          <ComposerStopButton onStop={() => {}} queued={2} />
          <ComposerQueueTray
            tabId="tab-1"
            editable={true}
            inline={true}
            items={[
              { sendId: "s1", correlationId: "c1", version: 1, preview: "Memory" },
              { sendId: "s2", correlationId: "c2", version: 1, preview: "Settings" },
            ]}
          />
        </>,
      );
    });

    const stopBtn = container.querySelector<HTMLButtonElement>('[data-testid="agent-stop"]');
    expect(stopBtn?.getAttribute("title")).toBe("Остановить и отправить 2 сообщения из очереди (Esc)");
    expect(stopBtn?.getAttribute("aria-label")).toBe("Остановить агента и отправить 2 сообщения из очереди");

    const queueBtn = container.querySelector<HTMLButtonElement>(".ct-ctx-bubble__open");
    expect(queueBtn?.getAttribute("aria-label")).toBe("В очереди: 2");
    expect(queueBtn?.textContent).toContain("В очереди");
  });

  it("LiquidFlip renders toggle-contextual Russian off/on labels", () => {
    act(() => {
      root.render(<LiquidFlip aria-label={t("Neighbors")} checked={true} onCheckedChange={() => {}} />);
    });

    const words = Array.from(container.querySelectorAll(".ct-liquid-flip__word")).map((el) => el.textContent);
    expect(words).toEqual(["выкл", "вкл"]);
    const toggleBtn = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggleBtn?.getAttribute("aria-label")).toBe("Контакты");
  });

  it("composeSelectionAsk keeps the outbound agent prompt in English when Russian locale is active", () => {
    const prompt = composeSelectionAsk("Memory panel", "Settings", "Explain this value");
    expect(prompt).toBe("Question about Memory panel:\nExplain this value\n\nQuoted:\n> Settings");
    expect(prompt).not.toContain("Настройки");
    expect(prompt).not.toContain("Память");
  });

  it("Memory filter chips translate displayed labels while preserving raw English filter values", () => {
    expect(Object.keys(MEMORY_KIND_LABELS)).toEqual([
      "skill",
      "fact",
      "note",
      "learning",
      "rule",
      "preference",
      "conversation",
      "peer",
      "script",
      "daily",
      "summary",
    ]);
    expect(memoryKindLabel("skill")).toBe("Навык");
    expect(memoryKindLabel("fact")).toBe("Факт");
    expect(memoryKindLabel("unknown_custom_kind")).toBe("unknown_custom_kind");
  });

  it("diff hunk references and pasted attachment filenames sent to agents stay English in Russian mode", () => {
    const ref = hunkReference("src/app.ts", {
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 2,
      header: "",
      lines: [" const a = 1;", "+const b = 2;"],
    });
    expect(ref.startsWith("Recorded change in `src/app.ts:1-2`:")).toBe(true);

    const pasted = new File(["hello"], "", { type: "text/plain" });
    expect(clipboardFileName(pasted)).toBe("Pasted text.txt");
  });
});
