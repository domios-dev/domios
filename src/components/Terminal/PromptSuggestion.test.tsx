import "./ChatComposer.composition.harness";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import type { PendingPrompt, Tab, TabStatus } from "../../lib/types";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { DraftStorageFixture } from "../../test/draftStorage.testdata";
import { ChatComposer } from "./ChatComposer";
import { LiveTranscriptContext, type LiveTranscriptHostState } from "./useLiveTranscriptPanel";
import {
  clearConsumedTurnKeysCache,
  createPromptSuggestionState,
  formatPromptSuggestionFirstLine,
  normalizePromptSuggestion,
  promptSuggestionReducer,
  resolveOfferedPromptSuggestion,
  type PromptSuggestionBlockers,
  type PromptSuggestionPayload,
} from "./promptSuggestionModel";
import {
  __setPromptSuggestionClientForTest,
  isPromptSuggestionEnabledForProvider,
  usePromptSuggestion,
} from "./usePromptSuggestion";
import { defaultConfig } from "../../hooks/useConfig";
import { fireResync } from "../../lib/resync";
import type { PromptSuggestionClient } from "./usePromptSuggestion";
import type { ProviderDescriptor } from "../../lib/types";

const PROMPT_SUGGESTION_CSS_PATH = path.resolve(
  process.cwd(),
  "src/components/Terminal/promptSuggestion.css",
);

function emptyMuxState(): ExtendedState {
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
    generation: 1,
    pendingCloses: [],
  };
}

function unblocked(): PromptSuggestionBlockers {
  return {
    draftEmpty: true,
    hasAttachments: false,
    hasCapsules: false,
    hasReply: false,
    agentBusy: false,
    hasPendingPrompt: false,
    hasPluginError: false,
    pickerOpen: false,
    mentionPickerOpen: false,
    composing: false,
    voiceActive: false,
    isActive: true,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
}

function setDomValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) throw new Error("textarea value setter unavailable");
  setter.call(el, value);
}

async function typeInto(el: HTMLTextAreaElement, value: string): Promise<void> {
  setDomValue(el, value);
  const event = new window.Event("input", { bubbles: true });
  Object.defineProperty(event, "isComposing", { value: false });
  Object.defineProperty(event, "inputType", { value: "insertText" });
  await act(async () => {
    el.dispatchEvent(event);
  });
}

function keydownEvent(
  key: string,
  options: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; code?: string } = {},
): KeyboardEvent {
  const event = new window.KeyboardEvent("keydown", {
    key,
    code: options.code ?? key,
    shiftKey: options.shiftKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
    altKey: options.altKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "isComposing", { value: false });
  return event;
}

interface ComposerHarnessProps {
  awaitingFirstRunChoice?: boolean;
  isActive?: boolean;
  attachments?: string[];
  pendingPrompt?: PendingPrompt | null;
  pluginError?: string | null;
  liveTranscript?: LiveTranscriptHostState | null;
}

interface ComposerHarness {
  el: HTMLTextAreaElement;
  shell: HTMLElement;
  host: HTMLDivElement;
  root: Root;
  sends: string[];
  dismissCalls: string[];
  parentKeydowns: string[];
  emitSuggestion: (payload: PromptSuggestionPayload) => Promise<void>;
  updateProps: (patch: Partial<ComposerHarnessProps>) => Promise<void>;
  updateMux: (mutate: (state: ExtendedState) => void) => Promise<void>;
  teardown: () => Promise<void>;
}

const activeHarnesses: ComposerHarness[] = [];
const originalMatchMedia = window.matchMedia;

function setCoarsePointerMatch(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(pointer: coarse)" ? matches : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop();
    if (h) await h.teardown();
  }
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: originalMatchMedia,
  });
  __setPromptSuggestionClientForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  clearConsumedTurnKeysCache();
});

async function mountComposer(
  tabId: string,
  options: {
    initialSuggestion?: PromptSuggestionPayload | null;
    props?: ComposerHarnessProps;
    tab?: Partial<Tab>;
    tabStatus?: TabStatus;
  } = {},
): Promise<ComposerHarness> {
  const sends: string[] = [];
  const dismissCalls: string[] = [];
  const parentKeydowns: string[] = [];
  const subscribers = new Set<(payload: PromptSuggestionPayload) => void>();

  __setPromptSuggestionClientForTest({
    async fetch() {
      return options.initialSuggestion ?? null;
    },
    async dismiss(id) {
      dismissCalls.push(id);
    },
    async subscribe(handler) {
      subscribers.add(handler);
      return () => {
        subscribers.delete(handler);
      };
    },
  });

  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_text") {
      sends.push(String(args?.text ?? ""));
      return {
        send_id: "send-1",
        tab_id: tabId,
        state: "held",
        error: null,
        ledger_id: "ledger-1",
        sequence: 1,
        retained_from: 0,
      };
    }
    if (command === "list_agent_providers" || command === "delayed_send_list" || command === "system_heartbeat_list") {
      return [];
    }
    return {};
  }) as never);
  __setListenForTest((async () => () => {}) as never);

  let state = emptyMuxState();
  state.tabs[tabId] = {
    id: tabId,
    title: "Agent",
    tab_type: "Terminal",
    pty_id: "pty-1",
    cwd: "/repo",
    workspace_id: "ws-1",
    agent_type: "claude",
    agent_session_id: "session-1",
    session_binding_nonce: "nonce-1",
    reported_session_binding_nonce: "nonce-1",
    boot_stage: "agent_ready",
    ...options.tab,
  };
  if (options.tabStatus) state.tabStatuses[tabId] = options.tabStatus;
  state.workspaces = [{ id: "ws-1", name: "Repo", tabs: [tabId], active_tab_id: tabId, cwd: "/repo" }];
  const store = createMuxStateStore(() => state);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  let setHarnessProps!: (patch: Partial<ComposerHarnessProps>) => void;

  function HarnessRoot() {
    const [props, setProps] = useState<ComposerHarnessProps>({
      isActive: true,
      attachments: [],
      pendingPrompt: null,
      pluginError: null,
      liveTranscript: null,
      ...options.props,
    });
    setHarnessProps = (patch) => setProps((prev) => ({ ...prev, ...patch }));
    return (
      <div onKeyDown={(e) => { parentKeydowns.push(e.key); }}>
        <DraftStorageFixture>
          <MuxStateStoreContext.Provider value={store}>
            <LiveTranscriptContext.Provider value={props.liveTranscript ?? null}>
              <ChatComposer
                tabId={tabId}
                tabProvider="claude"
                isActive={props.isActive}
                awaitingFirstRunChoice={props.awaitingFirstRunChoice}
                pendingPrompt={props.pendingPrompt ?? null}
                pluginError={props.pluginError ?? null}
                attachments={props.attachments ?? []}
                addAttachments={() => {}}
                removeAttachment={() => {}}
                clearAttachments={() => {}}
                handlePasteEvent={() => {}}
                onWillSendMessage={() => {}}
                addOptimistic={() => "opt-1"}
                updateOptimistic={() => {}}
                observeChatSendStatus={() => {}}
                showComposerError={() => {}}
              />
            </LiveTranscriptContext.Provider>
          </MuxStateStoreContext.Provider>
        </DraftStorageFixture>
      </div>
    );
  }

  await act(async () => {
    root.render(<HarnessRoot />);
  });
  await flush();

  const el = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]');
  const shell = host.querySelector<HTMLElement>('[data-testid="composer-input-shell"]');
  if (!el || !shell) throw new Error("ChatComposer failed to render textarea or shell");

  const harness: ComposerHarness = {
    el,
    shell,
    host,
    root,
    sends,
    dismissCalls,
    parentKeydowns,
    async emitSuggestion(payload) {
      await act(async () => {
        for (const handler of subscribers) handler(payload);
      });
      await flush();
    },
    async updateProps(patch) {
      await act(async () => {
        setHarnessProps(patch);
      });
      await flush();
    },
    async updateMux(mutate) {
      const next: ExtendedState = {
        ...state,
        tabs: { ...state.tabs },
        tabStatuses: { ...state.tabStatuses },
      };
      mutate(next);
      state = next;
      await act(async () => {
        store.notify();
      });
      await flush();
    },
    async teardown() {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

describe("promptSuggestionModel", () => {
  it("normalizes payloads and formats multi-line suggestions to a trimmed first line with ellipsis", () => {
    expect(normalizePromptSuggestion(null)).toBeNull();
    expect(normalizePromptSuggestion({ turn_key: "t1", text: "   \n  " })).toBeNull();
    expect(normalizePromptSuggestion({ turn_key: "t1", text: "Run tests" })).toEqual({
      turnKey: "t1",
      text: "Run tests",
    });

    expect(formatPromptSuggestionFirstLine("  Run tests  ")).toBe("Run tests");
    expect(formatPromptSuggestionFirstLine("  Run tests  \nInspect logs")).toBe("Run tests…");
    expect(formatPromptSuggestionFirstLine("\n  First real line\nSecond line")).toBe("First real line…");
    expect(formatPromptSuggestionFirstLine("Already trailing…\nSecond line")).toBe("Already trailing…");
  });

  it("blocks offering when any blocker holds and preserves consumed turn keys across re-delivery", () => {
    let state = createPromptSuggestionState("tab-1");
    state = promptSuggestionReducer(state, {
      type: "receive",
      payload: { tab_id: "tab-1", turn_key: "turn-a", text: "Check git diff" },
    });

    expect(resolveOfferedPromptSuggestion(state, "tab-1", unblocked())).toEqual({
      turnKey: "turn-a",
      text: "Check git diff",
    });
    expect(resolveOfferedPromptSuggestion(state, "tab-2", unblocked())).toBeNull();

    const blockedCases: Array<Partial<PromptSuggestionBlockers>> = [
      { draftEmpty: false },
      { hasAttachments: true },
      { hasCapsules: true },
      { hasReply: true },
      { awaitingFirstRunChoice: true },
      { agentBusy: true },
      { hasPendingPrompt: true },
      { hasPluginError: true },
      { pickerOpen: true },
      { mentionPickerOpen: true },
      { composing: true },
      { voiceActive: true },
      { isActive: false },
    ];
    for (const blocker of blockedCases) {
      expect(resolveOfferedPromptSuggestion(state, "tab-1", { ...unblocked(), ...blocker })).toBeNull();
    }

    state = promptSuggestionReducer(state, { type: "consume" });
    expect(resolveOfferedPromptSuggestion(state, "tab-1", unblocked())).toBeNull();

    // Same turn_key re-delivered after consumption stays hidden.
    state = promptSuggestionReducer(state, {
      type: "receive",
      payload: { tab_id: "tab-1", turn_key: "turn-a", text: "Check git diff" },
    });
    expect(resolveOfferedPromptSuggestion(state, "tab-1", unblocked())).toBeNull();

    // A new turn_key becomes offered.
    state = promptSuggestionReducer(state, {
      type: "receive",
      payload: { tab_id: "tab-1", turn_key: "turn-b", text: "Open PR" },
    });
    expect(resolveOfferedPromptSuggestion(state, "tab-1", unblocked())).toEqual({
      turnKey: "turn-b",
      text: "Open PR",
    });
  });
});

describe("ChatComposer prompt suggestions", () => {
  it.each([false, true])("keeps first-run waiting neutral for coarse pointer %s and permits typed work", async (coarse) => {
    setCoarsePointerMatch(coarse);
    const tabId = coarse ? "tab-first-run-touch" : "tab-first-run-keyboard";
    const h = await mountComposer(tabId);
    const placeholder = h.el.placeholder;
    await h.emitSuggestion({ tab_id: tabId, turn_key: "intro", text: "opaque hint" });
    const staleButton = h.host.querySelector<HTMLButtonElement>('[data-testid="prompt-suggestion-accept"]');
    await h.updateProps({ awaitingFirstRunChoice: true });
    await h.emitSuggestion({ tab_id: tabId, turn_key: "intro-late", text: "opaque late hint" });
    expect(h.el.placeholder).toBe(placeholder);
    expect(h.el.getAttribute("aria-describedby")).toBeNull();
    h.el.focus();
    await act(async () => {
      h.el.dispatchEvent(keydownEvent("Tab"));
      staleButton?.click();
    });
    expect(h.el.value).toBe("");
    expect(h.sends).toEqual([]);
    await typeInto(h.el, "opaque direct work");
    await act(async () => { h.el.dispatchEvent(keydownEvent("Enter")); });
    await flush();
    expect(h.sends).toEqual(["opaque direct work"]);
    await h.updateProps({ awaitingFirstRunChoice: false });
    await h.emitSuggestion({ tab_id: tabId, turn_key: "intro-late", text: "opaque late hint" });
    await act(async () => { h.el.dispatchEvent(keydownEvent("Tab")); });
    expect(h.el.value).toBe("");
    await h.emitSuggestion({ tab_id: tabId, turn_key: "fresh", text: "opaque fresh hint" });
    h.el.focus();
    await act(async () => { h.el.dispatchEvent(keydownEvent("Tab")); });
    expect(h.el.value).toBe("opaque fresh hint");
    expect(h.sends).toEqual(["opaque direct work"]);
  });

  it("1. renders only when every condition holds and hides on every blocker", async () => {
    setCoarsePointerMatch(false);
    const h = await mountComposer("tab-blockers", {
      initialSuggestion: {
        tab_id: "tab-blockers",
        turn_key: "turn-1",
        text: "Run the unit tests",
      },
      tab: {
        agent_runtime_state: {
          state: "loaded",
          epoch: 1,
          controls: {
            commands: [{ name: "help", description: "Show help" }],
          },
        } as Tab["agent_runtime_state"],
      },
    });

    // Offered when unblocked: overlay rendered, native placeholder blank, a11y description wired.
    const overlay = h.host.querySelector('[data-testid="prompt-suggestion-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("aria-hidden")).toBe("true");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-text"]')?.textContent).toBe("Run the unit tests");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-accept"]')?.textContent).toBe("Tab");
    expect(h.el.placeholder).toBe("");
    const descId = h.el.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    const srOnly = descId ? h.host.querySelector(`#${CSS.escape(descId)}`) : null;
    expect(srOnly?.textContent).toBe("Suggested: Run the unit tests. Press Tab to use it.");

    // Blocker: inactive tab hides it; returning to tab shows it again.
    await h.updateProps({ isActive: false });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    expect(h.el.getAttribute("aria-describedby")).toBeNull();
    await h.updateProps({ isActive: true });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: streaming / busy agent hides it; idle brings it back.
    await h.updateMux((s) => {
      s.tabStatuses["tab-blockers"] = "Working";
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    await h.updateMux((s) => {
      s.tabStatuses["tab-blockers"] = "Idle";
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: pendingPrompt hides it; clearing brings it back.
    await h.updateProps({
      pendingPrompt: { request_id: "r1", question: "Approve tool?", options: [{ label: "Yes", value: "y" }] },
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    await h.updateProps({ pendingPrompt: null });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: pluginError hides it; clearing brings it back.
    await h.updateProps({ pluginError: "Provider unavailable" });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    await h.updateProps({ pluginError: null });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: voice / liveLocked hides it; clearing brings it back.
    await h.updateProps({
      liveTranscript: {
        ownerId: "tab-blockers",
        locked: true,
        canOpen: () => true,
        open: () => {},
      },
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    await h.updateProps({ liveTranscript: null });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: IME composition hides it immediately; cancelled empty composition restores it.
    await act(async () => {
      h.el.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    await act(async () => {
      h.el.dispatchEvent(new window.Event("compositionend", { bubbles: true }));
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: attachments on mount hide it; clearing attachments shows it.
    const hAttach = await mountComposer("tab-attach-blocker", {
      initialSuggestion: { tab_id: "tab-attach-blocker", turn_key: "turn-a", text: "Inspect image" },
      props: { attachments: ["/tmp/shot.png"] },
    });
    expect(hAttach.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    await hAttach.updateProps({ attachments: [] });
    expect(hAttach.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Blocker: slash picker open (typing "/he") hides it.
    await typeInto(h.el, "/he");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
  });

  it("2. Tab inserts full multi-line text without sending and places caret at end", async () => {
    setCoarsePointerMatch(false);
    const fullText = "Run the verification suite\nand inspect any warnings\nbefore committing";
    const h = await mountComposer("tab-accept", {
      initialSuggestion: {
        tab_id: "tab-accept",
        turn_key: "turn-2",
        text: fullText,
      },
    });

    expect(h.host.querySelector('[data-testid="prompt-suggestion-text"]')?.textContent).toBe(
      "Run the verification suite…",
    );

    h.el.focus();
    const tabEvent = keydownEvent("Tab");
    await act(async () => {
      h.el.dispatchEvent(tabEvent);
    });
    await flush();

    expect(tabEvent.defaultPrevented).toBe(true);
    expect(h.el.value).toBe(fullText);
    expect(h.el.selectionStart).toBe(fullText.length);
    expect(h.el.selectionEnd).toBe(fullText.length);
    expect(h.sends).toEqual([]);
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();

    // Clearing the accepted draft does not bring back the consumed turn's suggestion.
    await typeInto(h.el, "");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
  });

  it("3. Tab passes through when no suggestion is visible or unfocused, and Shift+Tab always passes through", async () => {
    setCoarsePointerMatch(false);
    const hEmpty = await mountComposer("tab-no-suggestion", { initialSuggestion: null });
    hEmpty.el.focus();
    const plainTab = keydownEvent("Tab");
    await act(async () => {
      hEmpty.el.dispatchEvent(plainTab);
    });
    expect(plainTab.defaultPrevented).toBe(false);

    const hOffered = await mountComposer("tab-shift-tab", {
      initialSuggestion: { tab_id: "tab-shift-tab", turn_key: "turn-3", text: "Continue refactor" },
    });

    // Blurred textarea: Tab passes through without accepting.
    hOffered.el.blur();
    const blurredTab = keydownEvent("Tab");
    await act(async () => {
      hOffered.el.dispatchEvent(blurredTab);
    });
    expect(blurredTab.defaultPrevented).toBe(false);
    expect(hOffered.el.value).toBe("");

    // Focused textarea with Shift+Tab: passes through without accepting.
    hOffered.el.focus();
    const shiftTab = keydownEvent("Tab", { shiftKey: true });
    await act(async () => {
      hOffered.el.dispatchEvent(shiftTab);
    });
    expect(shiftTab.defaultPrevented).toBe(false);
    expect(hOffered.el.value).toBe("");
    expect(hOffered.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();
  });

  it("4. Esc dismisses for the turn, calls DELETE, and consumes the keypress", async () => {
    setCoarsePointerMatch(false);
    const h = await mountComposer("tab-esc", {
      initialSuggestion: { tab_id: "tab-esc", turn_key: "turn-4", text: "Summarize changes" },
    });

    let bubbledToDocument = false;
    const onDocumentKeydown = () => {
      bubbledToDocument = true;
    };
    document.addEventListener("keydown", onDocumentKeydown);

    h.el.focus();
    const esc = keydownEvent("Escape");
    try {
      await act(async () => {
        h.el.dispatchEvent(esc);
      });
      await flush();
    } finally {
      document.removeEventListener("keydown", onDocumentKeydown);
    }

    expect(esc.defaultPrevented).toBe(true);
    expect(h.parentKeydowns).toEqual([]);
    expect(bubbledToDocument).toBe(false);
    expect(h.dismissCalls).toEqual(["tab-esc"]);
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
    expect(h.el.placeholder).not.toBe("");

    // Re-emitting the dismissed turn_key keeps it hidden; a new turn_key appears.
    await h.emitSuggestion({ tab_id: "tab-esc", turn_key: "turn-4", text: "Summarize changes" });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();

    await h.emitSuggestion({ tab_id: "tab-esc", turn_key: "turn-5", text: "Draft commit message" });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-text"]')?.textContent).toBe("Draft commit message");
  });

  it("5. typing or adding attachments hides the suggestion and marks it consumed so clearing never restores it", async () => {
    setCoarsePointerMatch(false);
    const h = await mountComposer("tab-typing", {
      initialSuggestion: { tab_id: "tab-typing", turn_key: "turn-5", text: "Fix lint warnings" },
    });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    await typeInto(h.el, "x");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();

    await typeInto(h.el, "");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();

    // New turn arrives, then an attachment is added while offered and later removed.
    await h.emitSuggestion({ tab_id: "tab-typing", turn_key: "turn-6", text: "Check screenshot" });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    await h.updateProps({ attachments: ["/tmp/new.png"] });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();

    await h.updateProps({ attachments: [] });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
  });

  it("6. clicking the keycap equals Tab and focuses the textarea without stealing tab order", async () => {
    setCoarsePointerMatch(false);
    const fullText = "Explain the failure\nin detail";
    const h = await mountComposer("tab-click", {
      initialSuggestion: { tab_id: "tab-click", turn_key: "turn-6", text: fullText },
    });

    h.el.blur();
    const button = h.host.querySelector<HTMLButtonElement>('[data-testid="prompt-suggestion-accept"]');
    expect(button).not.toBeNull();
    expect(button?.tabIndex).toBe(-1);
    expect(button?.getAttribute("aria-label")).toBe("Use suggestion");
    expect(button?.getAttribute("title")).toBe("Use suggestion");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')?.querySelectorAll("button").length).toBe(1);

    const pointerDown = new window.Event("pointerdown", { bubbles: true, cancelable: true });
    await act(async () => {
      button!.dispatchEvent(pointerDown);
    });
    expect(pointerDown.defaultPrevented).toBe(true);

    await act(async () => {
      button!.click();
    });
    await flush();

    expect(h.el.value).toBe(fullText);
    expect(document.activeElement).toBe(h.el);
    expect(h.el.selectionStart).toBe(fullText.length);
    expect(h.el.selectionEnd).toBe(fullText.length);
    expect(h.sends).toEqual([]);
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
  });

  it("7. keeps the textarea size unchanged and stays inside ComposerCard", async () => {
    setCoarsePointerMatch(false);
    const h = await mountComposer("tab-height", { initialSuggestion: null });
    const baselineHeight = h.el.style.height;
    const baselineRows = h.el.rows;

    const longMultiline = `${"Very long suggestion text ".repeat(20)}\nSecond line\nThird line`;
    await h.emitSuggestion({ tab_id: "tab-height", turn_key: "turn-7", text: longMultiline });

    const overlay = h.host.querySelector('[data-testid="prompt-suggestion-overlay"]');
    expect(overlay).not.toBeNull();
    expect(h.shell.contains(overlay)).toBe(true);
    expect(h.el.style.height).toBe(baselineHeight);
    expect(h.el.rows).toBe(baselineRows);
  });

  it("8. coarse pointer renders Use chip with >= 32px hit area and tapping textarea only focuses", async () => {
    setCoarsePointerMatch(true);
    const h = await mountComposer("tab-coarse", {
      initialSuggestion: { tab_id: "tab-coarse", turn_key: "turn-8", text: "Deploy preview build" },
    });

    const button = h.host.querySelector<HTMLButtonElement>('[data-testid="prompt-suggestion-accept"]');
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Use");
    expect(button?.getAttribute("data-coarse")).toBe("true");

    const css = readFileSync(PROMPT_SUGGESTION_CSS_PATH, "utf8");
    expect(css).toMatch(/\.ct-prompt-suggestion__keycap--coarse\s*\{[^}]*min-width:\s*32px;[^}]*min-height:\s*32px;/s);

    // Tapping textarea focuses it and does not accept.
    await act(async () => {
      h.el.click();
      h.el.focus();
    });
    expect(h.el.value).toBe("");
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).not.toBeNull();

    // Deliberate tap on Use accepts and keeps textarea focused.
    await act(async () => {
      button!.click();
    });
    await flush();
    expect(h.el.value).toBe("Deploy preview build");
    expect(document.activeElement).toBe(h.el);
  });

  it("9. reduced motion preference disables the suggestion animation", () => {
    const css = readFileSync(PROMPT_SUGGESTION_CSS_PATH, "utf8");
    expect(css).toMatch(/\.ct-prompt-suggestion\s*\{[^}]*animation:\s*[^;]+;/s);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.ct-prompt-suggestion\s*\{[^}]*animation:\s*none;/s);
  });

  it("10. capability switch defaults on when omitted, respects explicit false and global off, and leaves Codex unchanged", () => {
    const nativeProvider = {
      id: "claude",
      agent_runtime: { sdkRuntime: { nativePromptSuggestions: true } },
    } as unknown as ProviderDescriptor;
    const codexProvider = {
      id: "codex",
      agent_runtime: { sdkRuntime: { nativePromptSuggestions: false } },
    } as unknown as ProviderDescriptor;

    const def = defaultConfig();
    expect(def.agent.native_prompt_suggestions).toBe(true);
    expect(isPromptSuggestionEnabledForProvider("claude", nativeProvider, def)).toBe(true);
    expect(isPromptSuggestionEnabledForProvider("claude", nativeProvider, null)).toBe(true);
    expect(isPromptSuggestionEnabledForProvider("codex", codexProvider, def)).toBe(true);

    const explicitOff = { ...def, agent: { ...def.agent, native_prompt_suggestions: false } };
    expect(isPromptSuggestionEnabledForProvider("claude", nativeProvider, explicitOff)).toBe(false);
    expect(isPromptSuggestionEnabledForProvider("codex", codexProvider, explicitOff)).toBe(true);

    const globalOff = { ...def, prompt_suggestions_enabled: false };
    expect(isPromptSuggestionEnabledForProvider("claude", nativeProvider, globalOff)).toBe(false);
    expect(isPromptSuggestionEnabledForProvider("codex", codexProvider, globalOff)).toBe(false);
  });

  it("11. typing invalidates pending server hints once and session switch/restore clears visible hints", async () => {
    setCoarsePointerMatch(false);
    const h = await mountComposer("tab-pending-inval", { initialSuggestion: null });
    await typeInto(h.el, "a");
    await typeInto(h.el, "ab");
    await flush();
    expect(h.dismissCalls).toEqual(["tab-pending-inval"]);

    await typeInto(h.el, "");
    await h.emitSuggestion({ tab_id: "tab-pending-inval", turn_key: "turn-restore", text: "Review diff" });
    expect(h.host.querySelector('[data-testid="prompt-suggestion-text"]')?.textContent).toBe("Review diff");

    await h.updateMux((s) => {
      s.tabs["tab-pending-inval"] = {
        ...s.tabs["tab-pending-inval"],
        session_binding_nonce: "nonce-2",
        agent_session_id: "session-2",
      };
    });
    await flush();
    expect(h.host.querySelector('[data-testid="prompt-suggestion-overlay"]')).toBeNull();
  });
});

describe("usePromptSuggestion native invalidation lifecycle", () => {
  interface HookProps {
    tabId: string;
    blockers: PromptSuggestionBlockers;
    enabled: boolean;
    sessionKey: string;
    invalidateOnInactive: boolean;
  }

  async function mountHook(
    initial: HookProps,
    serverState: { current: PromptSuggestionPayload | null },
    fetchOverride?: PromptSuggestionClient["fetch"],
  ) {
    const dismissCalls: Array<{ tabId: string; turnKey?: string }> = [];
    const subscribers = new Set<(payload: PromptSuggestionPayload) => void>();
    __setPromptSuggestionClientForTest({
      async fetch() {
        if (fetchOverride) return fetchOverride(initial.tabId);
        return serverState.current;
      },
      async dismiss(id, turnKey) {
        dismissCalls.push({ tabId: id, turnKey });
        if (!turnKey || serverState.current?.turn_key === turnKey) {
          serverState.current = null;
        }
      },
      async subscribe(handler) {
        subscribers.add(handler);
        return () => { subscribers.delete(handler); };
      },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let latest!: ReturnType<typeof usePromptSuggestion>;
    let setProps!: (patch: Partial<HookProps>) => void;

    function Probe() {
      const [props, setState] = useState<HookProps>(initial);
      setProps = (patch) => setState((prev) => ({ ...prev, ...patch }));
      latest = usePromptSuggestion(
        props.tabId,
        props.blockers,
        props.enabled,
        props.sessionKey,
        props.invalidateOnInactive,
      );
      return null;
    }

    await act(async () => { root.render(<Probe />); });
    await flush();

    return {
      get current() { return latest; },
      dismissCalls,
      async update(patch: Partial<HookProps>) {
        await act(async () => { setProps(patch); });
        await flush();
      },
      async emit(payload: PromptSuggestionPayload) {
        await act(async () => {
          for (const handler of subscribers) handler(payload);
        });
        await flush();
      },
      async unmount() {
        await act(async () => { root.unmount(); });
        host.remove();
      },
    };
  }

  it.each([false, true])("rejects loaded, waiting and delayed scopes and reopens for fresh advice (native %s)", async (native) => {
    const pending: Array<(payload: PromptSuggestionPayload | null) => void> = [];
    const h = await mountHook({
      tabId: "tab-intro-race", blockers: unblocked(), enabled: true,
      sessionKey: "session-1", invalidateOnInactive: native,
    }, { current: null }, () => new Promise((resolve) => { pending.push(resolve); }));
    const payload = (turn_key: string): PromptSuggestionPayload => ({ tab_id: "tab-intro-race", turn_key, text: "opaque advice" });
    try {
      const beforeWaiting = pending.shift();
      if (!beforeWaiting) throw new Error("initial fetch did not start");
      await h.emit(payload("loaded"));
      const staleAccept = h.current.accept;
      await h.update({ blockers: { ...unblocked(), awaitingFirstRunChoice: true } });
      expect(staleAccept()).toBeNull();
      expect(h.current.offered).toBeNull();
      await act(async () => { fireResync(); });
      await flush();
      const duringWaiting = pending[pending.length - 1];
      if (!duringWaiting) throw new Error("resync fetch did not start");
      await h.emit(payload("waiting-event"));
      await h.update({ blockers: unblocked() });
      await act(async () => {
        beforeWaiting(payload("before-waiting-fetch"));
        duringWaiting(payload("waiting-fetch"));
      });
      await flush();
      expect(h.current.offered).toBeNull();
      for (const key of ["loaded", "waiting-event", "before-waiting-fetch", "waiting-fetch"]) {
        await h.emit(payload(key));
        expect(h.current.accept()).toBeNull();
      }
      await h.emit(payload("fresh-after-reply"));
      expect(h.current.offered?.turnKey).toBe("fresh-after-reply");
      await act(async () => { expect(staleAccept()).toBe("opaque advice"); });
      await h.update({ blockers: { ...unblocked(), awaitingFirstRunChoice: true }, sessionKey: "session-2" });
      await h.emit(payload("restored-waiting"));
      expect(h.current.accept()).toBeNull();
      await h.update({ tabId: "other-tab", sessionKey: "other-session", blockers: unblocked() });
      await h.emit(payload("late-other-tab"));
      expect(h.current.accept()).toBeNull();
    } finally {
      await h.unmount();
    }
  });

  it.each([false, true])("ignores a blocked response after session replacement, including a return to the same key (native %s)", async (native) => {
    const pending: Array<(payload: PromptSuggestionPayload | null) => void> = [];
    const h = await mountHook({
      tabId: "replacement-tab", enabled: true, sessionKey: "session-a", invalidateOnInactive: native,
      blockers: unblocked(),
    }, { current: null }, () => new Promise((resolve) => { pending.push(resolve); }));
    try {
      const beforeWaiting = pending.shift();
      if (!beforeWaiting) throw new Error("initial fetch did not start");
      await h.update({ blockers: { ...unblocked(), awaitingFirstRunChoice: true } });
      const duringWaiting = pending.pop();
      if (!duringWaiting) throw new Error("waiting fetch did not start");
      await h.update({ sessionKey: "session-b", blockers: unblocked() });
      await h.update({ sessionKey: "session-a" });
      const replacement = { tab_id: "replacement-tab", turn_key: "reused-key", text: "replacement advice" };
      await h.emit(replacement);
      expect(h.current.offered?.text).toBe(replacement.text);
      const dismissalsBeforeLateResponse = h.dismissCalls.length;
      await act(async () => {
        beforeWaiting({ ...replacement, text: "retired pre-waiting advice" });
        duringWaiting({ ...replacement, text: "retired waiting advice" });
      });
      await flush();
      expect(h.current.offered?.text).toBe(replacement.text);
      expect(h.dismissCalls).toHaveLength(dismissalsBeforeLateResponse);
      await act(async () => { expect(h.current.accept()).toBe(replacement.text); });
    } finally {
      await h.unmount();
    }
  });

  it("keeps a remounted unanswered introduction blocked and releases only fresh advice", async () => {
    const initial: HookProps = {
      tabId: "restored-intro", enabled: true, sessionKey: "restored-session", invalidateOnInactive: false,
      blockers: { ...unblocked(), awaitingFirstRunChoice: true },
    };
    const server = { current: { tab_id: initial.tabId, turn_key: "restored-stale", text: "opaque advice" } as PromptSuggestionPayload | null };
    const first = await mountHook(initial, server);
    expect(first.current.accept()).toBeNull();
    await first.unmount();
    const restored = await mountHook(initial, server);
    try {
      expect(restored.current.accept()).toBeNull();
      await restored.emit({ tab_id: initial.tabId, turn_key: "restored-late", text: "opaque late advice" });
      await restored.update({ blockers: unblocked() });
      await restored.emit({ tab_id: initial.tabId, turn_key: "restored-late", text: "opaque late advice" });
      expect(restored.current.accept()).toBeNull();
      await restored.emit({ tab_id: initial.tabId, turn_key: "restored-fresh", text: "opaque fresh advice" });
      expect(restored.current.offered?.turnKey).toBe("restored-fresh");
    } finally {
      await restored.unmount();
    }
  });

  it("invalidates visible and pending native hints across switch-away-back and inactive mounts until a new eligible turn", async () => {
    const server = { current: { tab_id: "tab-vis", turn_key: "t-vis-1", text: "Check logs" } as PromptSuggestionPayload | null };
    const h1 = await mountHook({
      tabId: "tab-vis",
      blockers: unblocked(),
      enabled: true,
      sessionKey: "claude:n1",
      invalidateOnInactive: true,
    }, server);
    try {
      expect(h1.current.offered?.text).toBe("Check logs");
      await h1.update({ blockers: { ...unblocked(), isActive: false } });
      expect(h1.dismissCalls).toEqual([{ tabId: "tab-vis", turnKey: "t-vis-1" }]);
      await h1.update({ blockers: unblocked() });
      expect(h1.current.offered).toBeNull();
      await h1.emit({ tab_id: "tab-vis", turn_key: "t-vis-1", text: "Check logs" });
      expect(h1.current.offered).toBeNull();
      // New eligible turn re-opens offering.
      await h1.update({ blockers: { ...unblocked(), agentBusy: true } });
      await h1.update({ blockers: unblocked() });
      await h1.emit({ tab_id: "tab-vis", turn_key: "t-vis-2", text: "Run build" });
      expect(h1.current.offered?.text).toBe("Run build");
    } finally {
      await h1.unmount();
    }

    // Pending hint: switch away before arrival, switch back, late offer dropped until new turn.
    const pendingServer = { current: null as PromptSuggestionPayload | null };
    const h2 = await mountHook({
      tabId: "tab-pend",
      blockers: unblocked(),
      enabled: true,
      sessionKey: "claude:n1",
      invalidateOnInactive: true,
    }, pendingServer);
    try {
      await h2.update({ blockers: { ...unblocked(), isActive: false } });
      expect(h2.dismissCalls).toEqual([{ tabId: "tab-pend", turnKey: undefined }]);
      await h2.update({ blockers: unblocked() });
      await h2.emit({ tab_id: "tab-pend", turn_key: "t-pend-1", text: "Late after blur" });
      expect(h2.current.offered).toBeNull();
      expect(h2.dismissCalls[h2.dismissCalls.length - 1]).toEqual({ tabId: "tab-pend", turnKey: "t-pend-1" });
      await h2.update({ blockers: { ...unblocked(), agentBusy: true } });
      await h2.update({ blockers: unblocked() });
      await h2.emit({ tab_id: "tab-pend", turn_key: "t-pend-2", text: "Fresh hint" });
      expect(h2.current.offered?.text).toBe("Fresh hint");
    } finally {
      await h2.unmount();
    }

    // Mounted inactive: does not fetch while inactive, ignores background turns, and invalidates stale hint on entry.
    const inactiveServer = { current: { tab_id: "tab-inact", turn_key: "t-inact-1", text: "Mounted inactive" } as PromptSuggestionPayload | null };
    const h3 = await mountHook({
      tabId: "tab-inact",
      blockers: { ...unblocked(), isActive: false },
      enabled: true,
      sessionKey: "claude:n1",
      invalidateOnInactive: true,
    }, inactiveServer);
    try {
      expect(h3.current.offered).toBeNull();
      expect(h3.dismissCalls).toEqual([]);
      // A turn that starts and ends while inactive must not open offering on later activation.
      await h3.update({ blockers: { ...unblocked(), isActive: false, agentBusy: true } });
      await h3.update({ blockers: { ...unblocked(), isActive: false, agentBusy: false } });
      await h3.update({ blockers: unblocked() });
      expect(h3.current.offered).toBeNull();
      expect(h3.dismissCalls).toEqual([{ tabId: "tab-inact", turnKey: "t-inact-1" }]);
      await h3.emit({ tab_id: "tab-inact", turn_key: "t-inact-2", text: "Arrived before active turn" });
      expect(h3.current.offered).toBeNull();
      expect(h3.dismissCalls[h3.dismissCalls.length - 1]).toEqual({ tabId: "tab-inact", turnKey: "t-inact-2" });
      await h3.update({ blockers: { ...unblocked(), agentBusy: true } });
      await h3.update({ blockers: unblocked() });
      await h3.emit({ tab_id: "tab-inact", turn_key: "t-inact-3", text: "New active turn" });
      expect(h3.current.offered?.text).toBe("New active turn");
    } finally {
      await h3.unmount();
    }
  });

  it("blocks delayed offer after typing and clearing during a turn, blocks stale re-enable, and keeps Codex unchanged", async () => {
    const server = { current: null as PromptSuggestionPayload | null };
    const h = await mountHook({
      tabId: "tab-type",
      blockers: { ...unblocked(), agentBusy: true },
      enabled: true,
      sessionKey: "claude:n1",
      invalidateOnInactive: true,
    }, server);
    try {
      await act(async () => { h.current.consumeOnInput(); });
      await h.update({ blockers: { ...unblocked(), agentBusy: true, draftEmpty: false } });
      await h.update({ blockers: { ...unblocked(), agentBusy: true, draftEmpty: true } });
      await h.update({ blockers: unblocked() });
      await h.emit({ tab_id: "tab-type", turn_key: "t-typed-1", text: "Delayed after type-clear" });
      expect(h.current.offered).toBeNull();
      expect(h.dismissCalls).toEqual([
        { tabId: "tab-type", turnKey: undefined },
        { tabId: "tab-type", turnKey: "t-typed-1" },
      ]);

      // New eligible turn works.
      await h.update({ blockers: { ...unblocked(), agentBusy: true } });
      await h.update({ blockers: unblocked() });
      await h.emit({ tab_id: "tab-type", turn_key: "t-typed-2", text: "Review diff" });
      expect(h.current.offered?.text).toBe("Review diff");

      // Disable and re-enter does not resurrect stale server hint; unmount does not delete newer turns.
      server.current = { tab_id: "tab-type", turn_key: "t-stale-dis", text: "Stale before disable" };
      const dismissBeforeDisable = h.dismissCalls.length;
      await h.update({ enabled: false });
      expect(h.dismissCalls.length).toBe(dismissBeforeDisable);
      await h.update({ enabled: true });
      expect(h.current.offered).toBeNull();
      expect(h.dismissCalls[h.dismissCalls.length - 1]).toEqual({ tabId: "tab-type", turnKey: "t-stale-dis" });

      const dismissBeforeUnmount = h.dismissCalls.length;
      await h.unmount();
      expect(h.dismissCalls.length).toBe(dismissBeforeUnmount);
    } catch (err) {
      await h.unmount();
      throw err;
    }

    // Codex (invalidateOnInactive = false) preserves hide-and-reshow on tab switch.
    const codexServer = { current: { tab_id: "tab-codex", turn_key: "cx-1", text: "Run cargo test" } as PromptSuggestionPayload | null };
    const cx = await mountHook({
      tabId: "tab-codex",
      blockers: unblocked(),
      enabled: true,
      sessionKey: "codex:n1",
      invalidateOnInactive: false,
    }, codexServer);
    try {
      expect(cx.current.offered?.text).toBe("Run cargo test");
      await cx.update({ blockers: { ...unblocked(), isActive: false } });
      expect(cx.current.offered).toBeNull();
      expect(cx.dismissCalls).toEqual([]);
      await cx.update({ blockers: unblocked() });
      expect(cx.current.offered?.text).toBe("Run cargo test");
    } finally {
      await cx.unmount();
    }
  });
});
