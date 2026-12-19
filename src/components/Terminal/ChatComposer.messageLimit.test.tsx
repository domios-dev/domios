import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { formatAttachmentMarker } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { ProviderDescriptor } from "../../lib/types";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ChatComposer } from "./ChatComposer";
import { composerReplyStore } from "./composerReply";
import type { InlineAttachmentSink } from "./useComposerCapsules";

vi.mock("../../lib/frontendUpdate/draftStorage", () => ({
  createDraftStorage: () => ({ read: async () => new Map<string, string>(), write: async () => {} }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stored = vi.hoisted(() => ({
  path: String.raw`C:\Users\dev\AppData\Local\Temp\codeterm-chat\oversized-message.txt`,
  blobs: [] as { name: string; text: Promise<string> }[],
}));

vi.mock("./voice/audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice/audio")>()),
  storeBlob: async (blob: Blob, name: string) => {
    stored.blobs.push({ name, text: blob.text() });
    return stored.path;
  },
}));

function baseDescriptor(id: string, overrides: Partial<ProviderDescriptor> = {}): ProviderDescriptor {
  return {
    schema_version: 28,
    id,
    display_name: "Opaque Agent",
    transport: "chat_backend",
    system_prompt_delivery: "session_config",
    available_models: [],
    settings_schema: [],
    notifications_schema: [],
    supports_lazy_skills: false,
    has_hooks: false,
    supports_chat_ui: true,
    attachments: { filePaths: true, inlineText: true, imagePaths: true },
    ...overrides,
  };
}

function makeMuxState(tabId: string, provider: string | null, launchProfile?: string): ExtendedState {
  return {
    workspaces: [],
    tabs: {
      [tabId]: {
        id: tabId,
        pty_id: null,
        tab_type: "Terminal",
        title: "Composer",
        cwd: null,
        agent_type: provider,
        ...(launchProfile ? { agent_runtime_config: { launchProfile } } : {}),
      },
    },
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

interface Call { command: string; args: Record<string, unknown> }
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  __setInvokeForTest(null);
  __setListenForTest(null);
  setAgentDescriptors([]);
  composerReplyStore.clear();
  stored.blobs.length = 0;
  vi.restoreAllMocks();
  try { window.localStorage.clear(); } catch { /* storage may be unavailable */ }
});

async function renderComposer({
  tabId,
  provider,
  descriptors,
  launchProfile,
}: {
  tabId: string;
  provider: string | null;
  descriptors: ProviderDescriptor[];
  launchProfile?: string;
}) {
  setAgentDescriptors(descriptors);
  const calls: Call[] = [];
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "delayed_send_list") return [];
    if (command === "chat_send_text") {
      return { send_id: "s1", tab_id: tabId, state: "written", error: null, ledger_id: "l1", sequence: 1, retained_from: 1 };
    }
    return {};
  }) as never);
  __setListenForTest((async () => () => {}) as never);
  const sink = createRef<InlineAttachmentSink | null>() as { current: InlineAttachmentSink | null };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(
    <MuxStateStoreContext.Provider value={createMuxStateStore(() => makeMuxState(tabId, provider, launchProfile))}>
      <ChatComposer
        tabId={tabId}
        tabProvider={provider}
        pendingPrompt={null}
        attachments={[]}
        addAttachments={() => {}}
        removeAttachment={() => {}}
        clearAttachments={() => {}}
        handlePasteEvent={() => {}}
        onWillSendMessage={() => {}}
        addOptimistic={() => "optimistic"}
        updateOptimistic={() => {}}
        observeChatSendStatus={() => {}}
        showComposerError={() => {}}
        inlineAttachmentSink={sink}
      />
    </MuxStateStoreContext.Provider>,
  ));
  const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  return { textarea, calls, sink };
}

async function setValue(el: HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.setSelectionRange(caret, caret);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(el: HTMLTextAreaElement) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

it("keeps sending byte-identical when the provider declares no message limit", async () => {
  const { textarea, calls } = await renderComposer({
    tabId: "no-limit-tab",
    provider: "opaque-unlimited",
    descriptors: [baseDescriptor("opaque-unlimited")],
  });
  const payload = "x".repeat(200_000);
  await setValue(textarea, payload);
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).toBeNull();
  await pressEnter(textarea);
  const sent = calls.filter((call) => call.command === "chat_send_text").map((call) => call.args.text);
  expect(sent).toEqual([payload]);
});

it("warns before sending on UTF-8 byte overflow from a launch profile limit, allows dismiss to keep editing, blocks send, and converts to a file attachment with undo and focus preserved", async () => {
  const descriptor = baseDescriptor("opaque-runtime", {
    agent_runtime: {
      launchProfiles: {
        "opaque-profile": {
          binary: "opaque-bin",
          args: [],
          maxMessageBytes: 240,
        },
      },
    },
  });
  const { textarea, calls } = await renderComposer({
    tabId: "limited-tab",
    provider: "opaque-runtime",
    descriptors: [descriptor],
    launchProfile: "opaque-profile",
  });

  // 85 euro signs = 85 UTF-16 chars, 255 UTF-8 bytes (> 240 bytes)
  const oversized = "€".repeat(85);
  await setValue(textarea, oversized);

  const notice = host!.querySelector('[data-testid="composer-message-limit-notice"]');
  expect(notice).not.toBeNull();
  expect(notice!.textContent).toContain("This message is too long to send inline.");

  // Pressing Enter while over limit must not send and must keep the draft.
  await pressEnter(textarea);
  expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
  expect(textarea.value).toBe(oversized);

  // Dismiss ("Keep editing") hides the strip; pressing Enter while still over re-shows it instead of sending.
  const dismiss = host!.querySelector<HTMLButtonElement>('button[aria-label="Keep editing"]')!;
  expect(dismiss).not.toBeNull();
  await act(async () => { dismiss.click(); });
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).toBeNull();

  await pressEnter(textarea);
  expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).not.toBeNull();
  expect(textarea.value).toBe(oversized);

  // Spy on execCommand so we prove native browser undo records the replacement step.
  const execCalls: Array<{ cmd: string; value?: string }> = [];
  const originalExec = document.execCommand;
  document.execCommand = vi.fn((cmd: string, _showUi?: boolean, value?: string) => {
    execCalls.push({ cmd, value });
    if (cmd === "insertText" && typeof value === "string") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    return false;
  }) as typeof document.execCommand;

  try {
    const attachButton = Array.from(host!.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => btn.textContent?.includes("Attach as file"))!;
    expect(attachButton).toBeDefined();
    await act(async () => { attachButton.click(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(stored.blobs).toHaveLength(1);
    expect(await stored.blobs[0]!.text).toBe(oversized);
    expect(execCalls.some((entry) => entry.cmd === "insertText")).toBe(true);
    expect(document.activeElement).toBe(textarea);
    expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).toBeNull();
    // Draft stays kept in composer until explicitly sent.
    expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
    expect(textarea.value.length).toBeGreaterThan(0);

    // Sending now delivers the text attachment marker.
    await pressEnter(textarea);
    const sent = calls.filter((call) => call.command === "chat_send_text").map((call) => call.args.text);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(formatAttachmentMarker(stored.path, "text", "text1 · 1 line"));
  } finally {
    document.execCommand = originalExec;
  }
});

it("preserves an existing image capsule when converting oversized prose to a file attachment", async () => {
  const descriptor = baseDescriptor("opaque-runtime-cap", {
    agent_runtime: {
      launchProfiles: {
        "opaque-profile": {
          binary: "opaque-bin",
          args: [],
          maxMessageBytes: 300,
        },
      },
    },
  });
  const { textarea, calls, sink } = await renderComposer({
    tabId: "limited-existing-cap-tab",
    provider: "opaque-runtime-cap",
    descriptors: [descriptor],
    launchProfile: "opaque-profile",
  });

  const imagePath = String.raw`C:\tmp\pic.png`;
  await act(async () => {
    sink.current?.([{ path: imagePath, kind: "image" }]);
  });
  const existingToken = textarea.value.trim();
  const prose = "a".repeat(320);
  await setValue(textarea, `${existingToken} ${prose}`);
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).not.toBeNull();

  const attachButton = Array.from(host!.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("Attach as file"))!;
  await act(async () => { attachButton.click(); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });

  expect(stored.blobs).toHaveLength(1);
  expect(await stored.blobs[0]!.text).toBe(prose);
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).toBeNull();

  await pressEnter(textarea);
  const sent = calls.filter((call) => call.command === "chat_send_text").map((call) => call.args.text);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(formatAttachmentMarker(imagePath, "image", "image1"));
  expect(sent[0]).toContain(formatAttachmentMarker(stored.path, "text", "text1 · 1 line"));
});

it("counts serialized reply quote bytes toward the provider limit", async () => {
  const descriptor = baseDescriptor("opaque-reply-limit", {
    agent_runtime: {
      launchProfiles: {
        "opaque-profile": {
          binary: "opaque-bin",
          args: [],
          maxMessageBytes: 120,
        } as never,
      },
    },
  });
  const { textarea, calls } = await renderComposer({
    tabId: "reply-limit-tab",
    provider: "opaque-reply-limit",
    descriptors: [descriptor],
    launchProfile: "opaque-profile",
  });

  await act(async () => {
    composerReplyStore.set("reply-limit-tab", {
      label: "Reply to Agent",
      excerpt: "Long quoted excerpt that adds Domios reply marker framing bytes",
      ref: "msg-42",
      content: "Full quoted message content",
    });
    await Promise.resolve();
    await Promise.resolve();
  });

  // Short typed text, but combined with the reply marker exceeds 120 UTF-8 bytes.
  await setValue(textarea, "short note");
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).not.toBeNull();
  await pressEnter(textarea);
  expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
});

it("keeps the notice visible and preserves the draft across repeated sends when post-prepare expansion exceeds the limit", async () => {
  const tabId = "mesh:peer-a/remote-limit-tab";
  const descriptor = baseDescriptor("opaque-remote-limit", {
    agent_runtime: {
      launchProfiles: {
        "opaque-profile": {
          binary: "opaque-bin",
          args: [],
          maxMessageBytes: 120,
        },
      },
    },
  });
  setAgentDescriptors([descriptor]);
  const calls: Call[] = [];
  __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "delayed_send_list") return [];
    if (command === "mesh_transfer_attachment") {
      return { path: `/remote/storage/${"segment-".repeat(18)}file.txt` };
    }
    if (command === "chat_send_text") {
      return { send_id: "s1", tab_id: tabId, state: "written", error: null, ledger_id: "l1", sequence: 1, retained_from: 1 };
    }
    return {};
  }) as never);
  __setListenForTest((async () => () => {}) as never);
  const sink = createRef<InlineAttachmentSink | null>() as { current: InlineAttachmentSink | null };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(
    <MuxStateStoreContext.Provider value={createMuxStateStore(() => makeMuxState(tabId, "opaque-remote-limit", "opaque-profile"))}>
      <ChatComposer
        tabId={tabId}
        tabProvider="opaque-remote-limit"
        pendingPrompt={null}
        attachments={[]}
        addAttachments={() => {}}
        removeAttachment={() => {}}
        clearAttachments={() => {}}
        handlePasteEvent={() => {}}
        onWillSendMessage={() => {}}
        addOptimistic={() => "optimistic"}
        updateOptimistic={() => {}}
        observeChatSendStatus={() => {}}
        showComposerError={() => {}}
        inlineAttachmentSink={sink}
      />
    </MuxStateStoreContext.Provider>,
  ));
  const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;

  // Short local file capsule fits under 120 bytes before remote transfer expands the path.
  await act(async () => {
    sink.current?.([{ path: "/a.txt", kind: "text" }]);
  });
  const initialDraft = textarea.value.trim();
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).toBeNull();

  // First Enter: prepareChatDelivery expands path past 120 bytes -> blocks send, restores draft, keeps notice visible.
  await pressEnter(textarea);
  await act(async () => { await Promise.resolve(); });
  expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
  expect(textarea.value.trim()).toBe(initialDraft);
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).not.toBeNull();

  // Second Enter within duplicate window: must NOT wipe the restored draft and must keep notice visible.
  await pressEnter(textarea);
  await act(async () => { await Promise.resolve(); });
  expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
  expect(textarea.value.trim()).toBe(initialDraft);
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).not.toBeNull();

  // Editing the draft clears the forced notice.
  await setValue(textarea, "short");
  expect(host!.querySelector('[data-testid="composer-message-limit-notice"]')).toBeNull();
});

it("hides Attach as file when the provider does not support file path attachments", async () => {
  const descriptor = baseDescriptor("opaque-text-only", {
    attachments: { filePaths: false, inlineText: true, imagePaths: false },
    max_message_bytes: 50,
  } as Partial<ProviderDescriptor>);
  const { textarea, calls } = await renderComposer({
    tabId: "text-only-tab",
    provider: "opaque-text-only",
    descriptors: [descriptor],
  });

  await setValue(textarea, "a".repeat(60));
  const notice = host!.querySelector('[data-testid="composer-message-limit-notice"]');
  expect(notice).not.toBeNull();
  const attachButton = Array.from(notice!.querySelectorAll("button"))
    .find((btn) => btn.textContent?.includes("Attach as file"));
  expect(attachButton).toBeUndefined();
  await pressEnter(textarea);
  expect(calls.filter((call) => call.command === "chat_send_text")).toHaveLength(0);
});
