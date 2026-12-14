import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { SecureInputContext, type SecureInputContextValue } from "../SecureInput/SecureInputContext";
import { ChatComposer } from "./ChatComposer";
import { DraftStorageFixture } from "../../test/draftStorage.testdata";

type TestFn = () => void | Promise<void>;
const tests: Array<[string, TestFn]> = [];

function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}

function emptyMuxState(overrides: Partial<ExtendedState> = {}): ExtendedState {
  return {
    workspaces: [{ id: "ws-1", name: "Project", tabs: ["tab-a", "tab-b"], active_tab_id: "tab-a", cwd: "/repo" }],
    tabs: {
      "tab-a": { id: "tab-a", title: "Alpha", tab_type: "Terminal", pty_id: null, cwd: "/repo", workspace_id: "ws-1" },
      "tab-b": { id: "tab-b", title: "Beta", tab_type: "Terminal", pty_id: null, cwd: "/repo", workspace_id: "ws-1" },
    },
    teams: [],
    active_workspace_id: "ws-1",
    focused_tab_id: "tab-a",
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: { "ws-1": "tab-a" },
    generation: 1,
    pendingCloses: [],
    selectionOrigin: "user",
    selectionSeq: 1,
    ...overrides,
  };
}

function emptySecureInput(overrides: Partial<SecureInputContextValue> = {}): SecureInputContextValue {
  return {
    requests: [],
    dismissedIds: new Set(),
    submit: async (_requestId: string, _value: string, _expectedInstallationId: string) => {
      throw new Error("not used");
    },
    refuse: async (_requestId: string) => {},
    refreshBrowserAction: async (_requestId: string) => null,
    authorizeProviderLoginStart: async (
      _requestId: string,
      _expectedInstallationId: string,
      _methodId: string,
    ) => null,
    retry: async (_requestId: string) => {},
    dismiss: (_requestId: string) => {},
    setTabDocked: (_tabId: string, _docked: boolean) => {},
    ...overrides,
  };
}

function setMedia(matches: Record<string, boolean>): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: Boolean(matches[query]),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  return () => { window.matchMedia = original; };
}

function setDocumentHasFocus(focused: boolean): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(document, "hasFocus");
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused });
  return () => {
    if (descriptor) Object.defineProperty(document, "hasFocus", descriptor);
    else Reflect.deleteProperty(document, "hasFocus");
  };
}

function composerProps(tabId: string, isActive: boolean) {
  return {
    tabId,
    tabProvider: null,
    isActive,
    pendingPrompt: null,
    attachments: [] as string[],
    addAttachments: () => {},
    removeAttachment: () => {},
    clearAttachments: () => {},
    handlePasteEvent: () => {},
    onWillSendMessage: () => {},
    addOptimistic: () => "opt-1",
    updateOptimistic: () => {},
    observeChatSendStatus: () => {},
    showComposerError: () => {},
  };
}

interface MountHandle {
  host: HTMLDivElement;
  root: Root;
  cleanup: () => Promise<void>;
}

function createHost(): MountHandle {
  __setInvokeForTest((async (command: string) => {
    if (command === "list_agent_providers" || command === "delayed_send_list") return [];
    return {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);
  __setListenForTest((async () => () => {}) as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  return {
    host,
    root,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
      __setInvokeForTest(null);
      __setListenForTest(null);
    },
  };
}

test("switching the active chat tab on desktop focuses its composer with preventScroll", async () => {
  const restoreMedia = setMedia({});
  const restoreFocus = setDocumentHasFocus(true);
  const handle = createHost();
  try {
    let state = emptyMuxState({ activeTabIds: { "ws-1": "tab-a" }, focused_tab_id: "tab-a", selectionOrigin: "user", selectionSeq: 1 });
    const store = createMuxStateStore(() => state);

    const renderTabs = (activeId: "tab-a" | "tab-b") => (
      <DraftStorageFixture>
        <MuxStateStoreContext.Provider value={store}>
          <SecureInputContext.Provider value={emptySecureInput()}>
            <div data-tab-id="tab-a" inert={activeId !== "tab-a" || undefined}>
              <ChatComposer {...composerProps("tab-a", activeId === "tab-a")} />
            </div>
            <div data-tab-id="tab-b" inert={activeId !== "tab-b" || undefined}>
              <ChatComposer {...composerProps("tab-b", activeId === "tab-b")} />
            </div>
          </SecureInputContext.Provider>
        </MuxStateStoreContext.Provider>
      </DraftStorageFixture>
    );

    await act(async () => handle.root.render(renderTabs("tab-a")));
    const textareaA = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-a"]');
    const textareaB = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-b"]');
    assert.ok(textareaA && textareaB, "both composers mounted");
    assert.ok(document.activeElement === textareaA, "active tab composer focused on desktop mount");

    const focusOptions: Array<FocusOptions | undefined> = [];
    const origFocusB = textareaB.focus.bind(textareaB);
    textareaB.focus = (opts?: FocusOptions) => {
      focusOptions.push(opts);
      origFocusB(opts);
    };

    state = { ...state, activeTabIds: { "ws-1": "tab-b" }, focused_tab_id: "tab-b", selectionOrigin: "user", selectionSeq: 2 };
    await act(async () => handle.root.render(renderTabs("tab-b")));

    assert.ok(document.activeElement === textareaB, "switching to already-mounted chat tab focuses its composer");
    assert.equal(focusOptions.length, 1, "focused once without redundant calls");
    assert.equal(focusOptions[0]?.preventScroll, true, "uses preventScroll");
  } finally {
    await handle.cleanup();
    restoreFocus();
    restoreMedia();
  }
});

test("coarse pointer or no-hover device never auto-focuses on mount or tab switch", async () => {
  const mediaCases: Array<Record<string, boolean>> = [{ "(pointer: coarse)": true }, { "(hover: none)": true }];
  for (const media of mediaCases) {
    const restoreMedia = setMedia(media);
    const restoreFocus = setDocumentHasFocus(true);
    const handle = createHost();
    try {
      let state = emptyMuxState({ activeTabIds: { "ws-1": "tab-a" }, selectionOrigin: "user", selectionSeq: 1 });
      const store = createMuxStateStore(() => state);

      const renderTabs = (activeId: "tab-a" | "tab-b") => (
        <DraftStorageFixture>
          <MuxStateStoreContext.Provider value={store}>
            <SecureInputContext.Provider value={emptySecureInput()}>
              <div data-tab-id="tab-a" inert={activeId !== "tab-a" || undefined}>
                <ChatComposer {...composerProps("tab-a", activeId === "tab-a")} />
              </div>
              <div data-tab-id="tab-b" inert={activeId !== "tab-b" || undefined}>
                <ChatComposer {...composerProps("tab-b", activeId === "tab-b")} />
              </div>
            </SecureInputContext.Provider>
          </MuxStateStoreContext.Provider>
        </DraftStorageFixture>
      );

      await act(async () => handle.root.render(renderTabs("tab-a")));
      const textareaA = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-a"]');
      const textareaB = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-b"]');
      assert.ok(textareaA && textareaB);
      assert.ok(document.activeElement !== textareaA, "does not auto-focus on mount on touch");

      state = { ...state, activeTabIds: { "ws-1": "tab-b" }, focused_tab_id: "tab-b", selectionOrigin: "user", selectionSeq: 2 };
      await act(async () => handle.root.render(renderTabs("tab-b")));
      assert.ok(document.activeElement !== textareaB, "does not auto-focus on tab switch on touch");
    } finally {
      await handle.cleanup();
      restoreFocus();
      restoreMedia();
    }
  }
});

test("never steals focus from another input, an open modal dialog, an unfocused window, or background activation, and never defers to pending secure input", async () => {
  const restoreMedia = setMedia({});
  const handle = createHost();
  let restoreFocus = setDocumentHasFocus(true);
  try {
    let state = emptyMuxState({ activeTabIds: { "ws-1": "tab-b" }, focused_tab_id: "tab-b", selectionOrigin: "user", selectionSeq: 1 });
    const store = createMuxStateStore(() => state);

    const renderSingle = (isActive: boolean, opts?: { modal?: boolean; securePending?: boolean }) => (
      <DraftStorageFixture>
        <MuxStateStoreContext.Provider value={store}>
          <SecureInputContext.Provider
            value={emptySecureInput(opts?.securePending ? {
              requests: [{
                requestId: "req-1",
                targetInstallationId: "inst-1",
                targetMachineName: "Local",
                isRemote: false,
                consumer: { type: "provider_login", tab_id: "tab-b" },
                targetLabel: "Agent",
                kind: "code",
                reason: "Verify login",
                status: "pending",
                createdAtMs: 1,
                expiresAtMs: 60_000,
              }],
            } : {})}
          >
            <input data-testid="rename-field" aria-label="Rename tab" />
            {opts?.modal && <div role="dialog" aria-modal="true" aria-label="Settings"><button type="button">Close</button></div>}
            <ChatComposer {...composerProps("tab-b", isActive)} />
          </SecureInputContext.Provider>
        </MuxStateStoreContext.Provider>
      </DraftStorageFixture>
    );

    await act(async () => handle.root.render(renderSingle(false)));
    const rename = handle.host.querySelector<HTMLInputElement>('[data-testid="rename-field"]');
    const composer = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-b"]');
    assert.ok(rename && composer);

    rename.focus();
    state = { ...state, selectionOrigin: "user", selectionSeq: 2 };
    await act(async () => handle.root.render(renderSingle(true)));
    assert.ok(document.activeElement === rename, "does not steal focus from another focused input");

    await act(async () => handle.root.render(renderSingle(false)));
    rename.blur();
    state = { ...state, selectionOrigin: "user", selectionSeq: 3 };
    await act(async () => handle.root.render(renderSingle(true, { modal: true })));
    assert.ok(document.activeElement !== composer, "does not focus while a modal dialog is open");

    await act(async () => handle.root.render(renderSingle(false)));
    restoreFocus();
    restoreFocus = setDocumentHasFocus(false);
    state = { ...state, selectionOrigin: "user", selectionSeq: 4 };
    await act(async () => handle.root.render(renderSingle(true)));
    assert.ok(document.activeElement !== composer, "does not focus when app window is unfocused");

    await act(async () => handle.root.render(renderSingle(false)));
    restoreFocus();
    restoreFocus = setDocumentHasFocus(true);
    state = { ...state, selectionOrigin: "background", selectionSeq: 5 };
    await act(async () => handle.root.render(renderSingle(true)));
    assert.ok(document.activeElement !== composer, "does not focus on background activation");

    await act(async () => handle.root.render(renderSingle(false)));
    state = { ...state, selectionOrigin: "user", selectionSeq: 6 };
    await act(async () => handle.root.render(renderSingle(true, { securePending: true })));
    assert.ok(document.activeElement === composer, "a pending secure input request never holds the composer's focus");

    await act(async () => handle.root.render(renderSingle(false)));
    const otherComposer = document.createElement("textarea");
    handle.host.appendChild(otherComposer);
    otherComposer.focus();
    state = { ...state, selectionOrigin: "user", selectionSeq: 7 };
    await act(async () => handle.root.render(renderSingle(true)));
    assert.ok(document.activeElement === otherComposer, "does not steal focus from another visible composer");
    otherComposer.remove();

    await act(async () => handle.root.render(renderSingle(false)));
    state = { ...state, selectionOrigin: "user", selectionSeq: 8 };
    await act(async () => handle.root.render(renderSingle(true)));
    assert.ok(document.activeElement === composer, "focuses on clean user switch");
    composer.blur();
    await act(async () => handle.root.render(renderSingle(true)));
    assert.ok(document.activeElement !== composer, "does not re-focus on re-render while already active");
  } finally {
    await handle.cleanup();
    restoreFocus();
    restoreMedia();
  }
});

test("when a docked chat and selected tab activate together, only the selected tab takes focus", async () => {
  const restoreMedia = setMedia({});
  const restoreFocus = setDocumentHasFocus(true);
  const handle = createHost();
  try {
    const state = emptyMuxState({
      workspaces: [{ id: "ws-1", name: "Project", tabs: ["tab-docked", "tab-selected"], active_tab_id: "tab-selected", cwd: "/repo" }],
      tabs: {
        "tab-docked": { id: "tab-docked", title: "Docked", tab_type: "Terminal", pty_id: null, cwd: "/repo", workspace_id: "ws-1" },
        "tab-selected": { id: "tab-selected", title: "Selected", tab_type: "Terminal", pty_id: null, cwd: "/repo", workspace_id: "ws-1" },
      },
      activeTabIds: { "ws-1": "tab-selected" },
      focused_tab_id: "tab-selected",
      selectionOrigin: "user",
      selectionSeq: 1,
    });
    const store = createMuxStateStore(() => state);

    const renderWorkspace = (workspaceVisible: boolean) => (
      <DraftStorageFixture>
        <MuxStateStoreContext.Provider value={store}>
          <SecureInputContext.Provider value={emptySecureInput()}>
            <div data-tab-id="tab-docked" inert={!workspaceVisible || undefined}>
              <ChatComposer {...composerProps("tab-docked", workspaceVisible)} />
            </div>
            <div data-tab-id="tab-selected" inert={!workspaceVisible || undefined}>
              <ChatComposer {...composerProps("tab-selected", workspaceVisible)} />
            </div>
          </SecureInputContext.Provider>
        </MuxStateStoreContext.Provider>
      </DraftStorageFixture>
    );

    await act(async () => handle.root.render(renderWorkspace(false)));
    const dockedTextarea = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-docked"]');
    const selectedTextarea = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-selected"]');
    assert.ok(dockedTextarea && selectedTextarea);
    assert.ok(document.activeElement !== dockedTextarea);
    assert.ok(document.activeElement !== selectedTextarea);

    await act(async () => handle.root.render(renderWorkspace(true)));
    assert.ok(document.activeElement === selectedTextarea, "selected tab wins focus over earlier docked chat");
  } finally {
    await handle.cleanup();
    restoreFocus();
    restoreMedia();
  }
});

test("initial boot state with background or undefined origin does not auto-focus on mount", async () => {
  for (const originCase of [{ selectionOrigin: "background" as const, selectionSeq: 0 }, { selectionOrigin: undefined, selectionSeq: undefined }]) {
    const restoreMedia = setMedia({});
    const restoreFocus = setDocumentHasFocus(true);
    const handle = createHost();
    try {
      const state = emptyMuxState({
        activeTabIds: { "ws-1": "tab-a" },
        focused_tab_id: "tab-a",
        selectionOrigin: originCase.selectionOrigin,
        selectionSeq: originCase.selectionSeq,
      });
      const store = createMuxStateStore(() => state);
      await act(async () => handle.root.render(
        <DraftStorageFixture>
          <MuxStateStoreContext.Provider value={store}>
            <SecureInputContext.Provider value={emptySecureInput()}>
              <ChatComposer {...composerProps("tab-a", true)} />
            </SecureInputContext.Provider>
          </MuxStateStoreContext.Provider>
        </DraftStorageFixture>,
      ));
      const textarea = handle.host.querySelector<HTMLTextAreaElement>('textarea[data-tab-id="tab-a"]');
      assert.ok(textarea);
      assert.ok(document.activeElement !== textarea, "boot restore must not grab focus on page load");
    } finally {
      await handle.cleanup();
      restoreFocus();
      restoreMedia();
    }
  }
});

async function main() {
  for (const [name, fn] of tests) {
    await fn();
    console.log(`ok - ${name}`);
  }
  console.log(`\n✓ all ${tests.length} ChatComposer autoFocus tests green`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
