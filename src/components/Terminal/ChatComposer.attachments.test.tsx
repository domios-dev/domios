import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { configureDaemonFixture } from "../../test/daemonTransport.testdata";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { ProviderDescriptor } from "../../lib/types";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { ChatComposer } from "./ChatComposer";
import { addChatSend, readChatSends, removeChatSend } from "./chatSendStore";
import type { AccountAccessIssue } from "./prewriteAuthRefusal";
import { createChatErrorNotice, type ChatErrorIssue } from "./chatErrorNotice";
import { replyInComposer } from "./composerReply";
import { parseAttachmentMarkers } from "@codeterm/chat-core";
import { createTabsTransport } from "../../lib/transport/tabs";
import type { HttpMethod } from "../../lib/transportClient";
import { runtimePlan, runtimeResponse, runtimeReduce } from "../../../plugins/provider-acp/src/runtime";
import type { RuntimeContext, Operation } from "@codeterm/plugin-sdk";

vi.mock("../../lib/frontendUpdate/draftStorage", () => ({
  createDraftStorage: () => ({ read: async () => new Map<string, string>(), write: async () => {} }),
}));

beforeEach(() => configureDaemonFixture());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const readable = { filePaths: true, inlineText: true, imagePaths: true };
const inline = { filePaths: false, inlineText: true, imagePaths: false };
const images = { filePaths: false, inlineText: true, imagePaths: true };

const storeBlobSpy = vi.fn(async (_blob: Blob, _name: string) => "/opaque/picked.png");
vi.mock("./voice/audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice/audio")>()),
  storeBlob: (blob: Blob, name: string) => storeBlobSpy(blob, name),
}));

it("sends the image selected in Attach file on a runtime tab", async () => {
  setAgentDescriptors([{ id: "opaque", attachments: images } as ProviderDescriptor]);
  const sent: string[] = [];
  const initial: RuntimeContext = { tabId: "picked-tab", cwd: "/opaque", hostVersion: "1.19.1", epoch: 1,
    bindingNonce: "picker-nonce", settings: {}, providerSettings: {}, claimedSends: [], activeTurns: [], threadParents: [] };
  const init: Operation = { kind: "initialize" };
  runtimeResponse(initial, init, runtimePlan(initial, init).state, { kind: "success", value: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } }, authMethods: [] } });
  const open: Operation = { kind: "openThread", instructions: "", settings: {} };
  runtimeResponse(initial, open, runtimePlan(initial, open).state, { kind: "success", value: { sessionId: "picker-session" } });
  const transport = createTabsTransport({ async json<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    expect(method).toBe("POST");
    expect(path).toBe("/api/tabs/picked-tab/chat-send");
    const payload = body as { text: string; client_token: string };
    sent.push(payload.text);
    const input = { text: payload.text, attachments: parseAttachmentMarkers(payload.text).attachments.map(item => ({
      id: `attachment:${item.path}`, mimeType: "image/png", path: item.path, data: "cGl4ZWxz",
    })) };
    expect(input.attachments).toHaveLength(1);
    const context = { ...initial, threadId: "picker-session", claimedSends: [{ threadId: "picker-session", sendId: payload.client_token, input }] };
    const op: Operation = { kind: "submitTurn", threadId: "picker-session", sendId: payload.client_token, input, settings: {} };
    const plan = runtimePlan(context, op);
    expect(plan.action).toMatchObject({ kind: "request", call: { method: "session/prompt", params: {
      prompt: [{ type: "text", text: payload.text }, { type: "image", data: "cGl4ZWxz", mimeType: "image/png" }],
    } } });
    const reduction = runtimeReduce(context, null, [{ kind: "notification", method: "session/update", params: {
      sessionId: "picker-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "seen" } },
    } }]);
    const users = reduction.events.filter(event => event.kind === "chatItem" && event.item.type === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ item: { content: payload.text, attachments: input.attachments } });
    expect(reduction.events).toContainEqual(expect.objectContaining({ kind: "sendEvidence", sendId: payload.client_token }));
    expect(JSON.stringify(reduction.state)).not.toContain("cGl4ZWxz");
    return { send_id: "picked", tab_id: "picked-tab", state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
  } });
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      return await transport.chat_send_text(args ?? {}) as T;
    }
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = { workspaces: [], tabs: { "picked-tab": { id: "picked-tab", pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], notifications: [], tabStatuses: {}, toasts: [],
    activeTabIds: {}, generation: 1, pendingCloses: [], active_workspace_id: null, focused_tab_id: null } as ExtendedState;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}><>
      <ChatComposer tabId="picked-tab" tabProvider="opaque" pendingPrompt={null}
        attachments={[]} addAttachments={() => {}} removeAttachment={() => {}} clearAttachments={() => {}}
        handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => "picked"}
        updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={(error) => { throw new Error(error); }} />
    </></MuxStateStoreContext.Provider>));
    const picker = host.querySelector<HTMLInputElement>('[data-testid="composer-attach-input"]')!;
    Object.defineProperty(picker, "files", { value: [new File(["pixels"], "picked.png", { type: "image/png" })] });
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(editor.value).toContain("image");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, `${editor.value} inspect`);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true })));
    expect(sent).toHaveLength(1);
    expect(parseAttachmentMarkers(sent[0]).attachments.map(item => item.path)).toEqual(["/opaque/picked.png"]);
  } finally { await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]); }
});

it.each([
  ["file", "/opaque/note.txt", inline, false],
  ["image", "/opaque/photo.png", inline, false],
  ["file", "/opaque/note.txt", readable, true],
  ["image", "/opaque/photo.png", readable, true],
  ["unknown", "/opaque/note.txt", undefined, false],
  ["image-only runtime image", "/opaque/photo.png", images, true],
  ["image-only runtime file", "/opaque/note.txt", images, false],
  ["image-only runtime folder", "/opaque/folder", images, false],
] as const)("composer checks %s path capability before clearing: %s", async (_kind, path, capabilities, allowed) => {
  const descriptor = { id: "opaque", attachments: capabilities } as ProviderDescriptor;
  setAgentDescriptors([descriptor]);
  const sent: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      return { send_id: "sent", tab_id: "capability", state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
    }
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = { workspaces: [], tabs: { capability: { id: "capability", pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], notifications: [], tabStatuses: {}, toasts: [],
    activeTabIds: {}, generation: 1, pendingCloses: [], active_workspace_id: null, focused_tab_id: null } as ExtendedState;
  const store = createMuxStateStore(() => state);
  const clear = vi.fn();
  const optimistic = vi.fn(() => "sent");
  const updateOptimistic = vi.fn();
  const error = vi.fn();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={store}><>
      <ChatComposer tabId="capability" tabProvider="opaque" pendingPrompt={null}
        attachments={[path]} addAttachments={() => {}} removeAttachment={() => {}} clearAttachments={clear}
        handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={optimistic}
        updateOptimistic={updateOptimistic} observeChatSendStatus={() => {}} showComposerError={error} />
    </></MuxStateStoreContext.Provider>));
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "inspect opaque");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (!allowed) {
      const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
        clipboardData: { files: [], items: [], getData: () => "opaque text\n".repeat(500) },
      });
      await act(async () => editor.dispatchEvent(paste));
      expect(paste.defaultPrevented).toBe(false);
    }
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    expect(clear).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(optimistic).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(sent).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(parseAttachmentMarkers(sent[0]).attachments.map(item => item.path)).toEqual([path]);
      expect(updateOptimistic).toHaveBeenCalledWith("sent", sent[0]);
    }
    else {
      expect(editor.value).toBe("inspect opaque");
      expect(editor.getAttribute("aria-invalid")).toBe("true");
      expect(error).toHaveBeenCalledOnce();
    }
  } finally {
    await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]);
  }
});

it("sends Reply quotes inline on filePaths:false inlineText:true (ACP) via Enter and Send without file markers", async () => {
  storeBlobSpy.mockClear();
  setAgentDescriptors([{ id: "acp-fixture", attachments: images } as ProviderDescriptor]);
  const sent: string[] = [];
  const errors: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      return { send_id: `sent-${sent.length}`, tab_id: "acp-reply-tab", state: "delivered", ledger_id: "ledger", sequence: sent.length, retained_from: 0 } as T;
    }
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = { workspaces: [], tabs: { "acp-reply-tab": { id: "acp-reply-tab", pty_id: null, tab_type: "Terminal", title: "ACP", cwd: null } }, teams: [], notifications: [], tabStatuses: {}, toasts: [],
    activeTabIds: {}, generation: 1, pendingCloses: [], active_workspace_id: null, focused_tab_id: null } as ExtendedState;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}><>
      <ChatComposer tabId="acp-reply-tab" tabProvider="acp-fixture" pendingPrompt={null}
        attachments={[]} addAttachments={() => {}} removeAttachment={() => {}} clearAttachments={() => {}}
        handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => `opt-${sent.length + 1}`}
        updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={(msg) => errors.push(msg)} />
    </></MuxStateStoreContext.Provider>));

    await act(async () => replyInComposer("acp-reply-tab", {
      label: "Fermi", excerpt: "Done now.", ref: "m1", content: "Fermi:\n> Done **now**.",
    }));
    expect(storeBlobSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "follow up");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    expect(errors).toEqual([]);
    expect(sent).toEqual(["Fermi:\n> Done **now**.\n\nfollow up"]);
    expect(parseAttachmentMarkers(sent[0]).attachments).toEqual([]);
    expect(host.querySelector('[data-testid="reply-quote"]')).toBeNull();

    await act(async () => replyInComposer("acp-reply-tab", {
      label: "Fermi", excerpt: "Second quote", ref: "m2", content: "Fermi:\n> Second quote",
    }));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!
      .dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true })));
    expect(errors).toEqual([]);
    expect(sent).toEqual(["Fermi:\n> Done **now**.\n\nfollow up", "Fermi:\n> Second quote"]);
    expect(host.querySelector('[data-testid="reply-quote"]')).toBeNull();
  } finally {
    await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]);
  }
});

it("delivers a composer image send to an attachment-capable chat_backend tab", async () => {
  setAgentDescriptors([{
    id: "chat-backend-fixture",
    transport: "chat_backend",
    attachments: readable,
  } as ProviderDescriptor]);
  const sent: string[] = [];
  const transport = createTabsTransport({ async json<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    expect(method).toBe("POST");
    expect(path).toBe("/api/tabs/chat-backend-img/chat-send");
    const payload = body as { text: string; client_token: string };
    sent.push(payload.text);
    return {
      send_id: "cb-send-1",
      tab_id: "chat-backend-img",
      correlationId: payload.client_token,
      state: "delivered",
      error: null,
      ledger_id: "ledger",
      sequence: 1,
      retained_from: 0,
    } as T;
  } });
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") return await transport.chat_send_text(args ?? {}) as T;
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = {
    workspaces: [],
    tabs: {
      "chat-backend-img": {
        id: "chat-backend-img",
        pty_id: null,
        tab_type: "Terminal",
        title: "Scrivener",
        cwd: "/work",
        agent_type: "chat-backend-fixture",
        agent_session_id: "cb-session",
        session_binding_nonce: "cb-nonce",
        reported_session_binding_nonce: "cb-nonce",
        backing: { kind: "chat_backend", plugin_id: "chat-backend-fixture", session_id: "cb-session" },
      },
    },
    teams: [],
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
    active_workspace_id: null,
    focused_tab_id: null,
  } as ExtendedState;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}><>
      <ChatComposer tabId="chat-backend-img" tabProvider="chat-backend-fixture" pendingPrompt={null}
        attachments={[]} addAttachments={() => {}} removeAttachment={() => {}} clearAttachments={() => {}}
        handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => "cb-opt-1"}
        updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={(error) => { throw new Error(error); }} />
    </></MuxStateStoreContext.Provider>));
    const picker = host.querySelector<HTMLInputElement>('[data-testid="composer-attach-input"]')!;
    Object.defineProperty(picker, "files", { value: [new File(["pixels"], "picked.png", { type: "image/png" })] });
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, `${editor.value} check this screenshot`);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!
      .dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true })));
    expect(editor.value).toBe("");
    expect(sent).toHaveLength(1);
    expect(parseAttachmentMarkers(sent[0]).attachments.map(item => item.path)).toEqual(["/opaque/picked.png"]);
    expect(sent[0]).toContain("check this screenshot");
  } finally {
    await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]);
  }
});

it("surfaces the real attachment refusal cause and details on an image-incapable chat_backend tab", async () => {
  setAgentDescriptors([{
    id: "chat-backend-no-img",
    transport: "chat_backend",
    attachments: inline,
  } as ProviderDescriptor]);
  let issue: ChatErrorIssue | null = null;
  const notice = createChatErrorNotice("chat-backend-refused", {
    upsertToast: vi.fn(),
    dismissToast: vi.fn(),
    report: (next) => { issue = next; },
  });
  __setInvokeForTest(async <T,>(command: string): Promise<T> => {
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = {
    workspaces: [],
    tabs: {
      "chat-backend-refused": {
        id: "chat-backend-refused",
        pty_id: null,
        tab_type: "Terminal",
        title: "Scrivener",
        cwd: "/work",
        agent_type: "chat-backend-no-img",
        backing: { kind: "chat_backend", plugin_id: "chat-backend-no-img", session_id: "cb-session" },
      },
    },
    teams: [],
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
    active_workspace_id: null,
    focused_tab_id: null,
  } as ExtendedState;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}><>
      <ChatComposer tabId="chat-backend-refused" tabProvider="chat-backend-no-img" pendingPrompt={null}
        attachments={["/opaque/photo.png"]} addAttachments={() => {}} removeAttachment={() => {}} clearAttachments={() => {}}
        handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => "unused"}
        updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={notice.show} />
    </></MuxStateStoreContext.Provider>));
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "describe this");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    expect(issue).not.toBeNull();
    expect(issue!.title).toBe("That didn't go through");
    expect(issue!.detail).toContain("cannot read image attachments");
    expect(issue!.detail).not.toContain("The operation could not finish");
    expect(issue!.raw).toContain("cannot read image attachments");
  } finally {
    await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]);
  }
});

it("delivers an image as a file-path attachment on a chat_backend tab with filePaths only", async () => {
  setAgentDescriptors([{
    id: "chat-backend-files-only",
    transport: "chat_backend",
    attachments: { filePaths: true, inlineText: true, imagePaths: false },
  } as ProviderDescriptor]);
  const sent: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      return { send_id: "cb-file-fallback", tab_id: "chat-backend-files", state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
    }
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = {
    workspaces: [],
    tabs: {
      "chat-backend-files": {
        id: "chat-backend-files",
        pty_id: null,
        tab_type: "Terminal",
        title: "Scrivener",
        cwd: "/work",
        agent_type: "chat-backend-files-only",
        backing: { kind: "chat_backend", plugin_id: "chat-backend-files-only", session_id: "cb-session" },
      },
    },
    teams: [],
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
    active_workspace_id: null,
    focused_tab_id: null,
  } as ExtendedState;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}><>
      <ChatComposer tabId="chat-backend-files" tabProvider="chat-backend-files-only" pendingPrompt={null}
        attachments={["/opaque/photo.png"]} addAttachments={() => {}} removeAttachment={() => {}} clearAttachments={() => {}}
        handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={() => "opt-1"}
        updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={(err) => { throw new Error(err); }} />
    </></MuxStateStoreContext.Provider>));
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "saved path only");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    expect(sent).toHaveLength(1);
    expect(parseAttachmentMarkers(sent[0]).attachments.map(item => item.path)).toEqual(["/opaque/photo.png"]);
    expect(sent[0]).toContain("saved path only");
  } finally {
    await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]);
  }
});

it("gives a refused message back with its attachment and quote, and sends all of it again once", async () => {
  setAgentDescriptors([{ id: "opaque", attachments: readable } as ProviderDescriptor]);
  const sent: string[] = [];
  let refusing = true;
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      if (refusing) throw new Error("runtime_auth_refused: access_temporary: Couldn't check the account.");
      return { send_id: "sent", tab_id: "refused", state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
    }
    if (["delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state = { workspaces: [], tabs: { refused: { id: "refused", pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], notifications: [], tabStatuses: {}, toasts: [],
    activeTabIds: {}, generation: 1, pendingCloses: [], active_workspace_id: null, focused_tab_id: null } as ExtendedState;
  const store = createMuxStateStore(() => state);
  const issues: (AccountAccessIssue | undefined)[] = [];
  let held: string[] = [];
  let ids = 0;
  let setHeld!: (paths: string[]) => void;
  const addOptimistic = (content: string) => {
    const id = `refused-${ids += 1}`;
    addChatSend("refused", { id, correlationId: id, content, sentAtMs: ids });
    return id;
  };
  const Harness = () => {
    const [attachments, setAttachments] = useState(["/opaque/photo.png"]);
    held = attachments; setHeld = setAttachments;
    return <ChatComposer tabId="refused" tabProvider="opaque" pendingPrompt={null} accountRecheckKey="account"
      attachments={attachments} addAttachments={paths => setAttachments(now => [...new Set([...now, ...paths])])}
      removeAttachment={() => {}} clearAttachments={() => setAttachments([])}
      handlePasteEvent={() => {}} onWillSendMessage={() => {}} addOptimistic={addOptimistic}
      updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={(_message, access) => issues.push(access)} />;
  };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MuxStateStoreContext.Provider value={store}><Harness /></MuxStateStoreContext.Provider>));
    await act(async () => replyInComposer("refused", { label: "Quote", excerpt: "opaque quote", ref: "row", content: "opaque quote" }));
    const editor = host.querySelector<HTMLTextAreaElement>("textarea")!;
    const submit = async () => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "inspect opaque");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    };
    await submit();
    expect(sent).toHaveLength(1);
    const paths = parseAttachmentMarkers(sent[0]).attachments.map(item => item.path);
    expect(paths).toHaveLength(2);
    expect(editor.value).toBe("inspect opaque");
    expect(held).toEqual(["/opaque/photo.png"]);
    expect(host.textContent).toContain("opaque quote");
    expect(readChatSends("refused")).toHaveLength(0);

    await act(async () => setHeld(["/opaque/photo.png", "/opaque/added.png"]));
    await act(async () => { expect(issues[issues.length - 1]!.resume!()).toBe(false); });
    expect(sent).toHaveLength(1);

    await act(async () => setHeld(["/opaque/photo.png"]));
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    addChatSend("refused", { id: "another", correlationId: "another", content: "another", sentAtMs: 99 });
    await act(async () => { expect(issues[issues.length - 1]!.resume!()).toBe(false); });
    expect(sent).toHaveLength(2);
    removeChatSend("refused", "another");
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    await act(async () => { expect(issues[issues.length - 1]!.resume!()).toBe(true); });
    expect(sent).toHaveLength(4);
    expect(sent[3]).toBe(sent[0]);
    // Refused again after going out by itself: it stays whole, and the next try is the person's.
    expect(issues[issues.length - 1]!.resume).toBeUndefined();
    expect(held).toEqual(["/opaque/photo.png"]);

    refusing = false;
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    expect(sent.slice(1)).toEqual(Array(4).fill(sent[0]));
    expect(held).toEqual([]);
  } finally { await act(async () => root.unmount()); host.remove(); setAgentDescriptors([]); }
});
