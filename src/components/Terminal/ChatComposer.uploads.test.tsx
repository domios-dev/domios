import { muxMockFetch } from "../../lib/muxMockFetch.testdata";
import { AgentRuntimeBanner } from "./AgentRuntimeBanner";
import { beforeEach as beforeDaemonCase } from "vitest";
import { configureDaemonFixture } from "../../test/daemonTransport.testdata";
beforeDaemonCase(() => configureDaemonFixture());
import { Blob as BrowserBlob, File as BrowserFile, FormData as BrowserFormData } from "happy-dom";
import { act, createRef, useState } from "react";
import { flushSync } from "react-dom";
import { addChatSend, useChatSends, removeChatSend } from "./chatSendStore";
import { DroppedUploadNotice } from "./DroppedUploadNotice";
import { ChatDeliveryState } from "./ChatDeliveryState";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LocalArtifactScope, MessageBubble } from "@codeterm/chat-ui";
import { parseAttachmentMarkers } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { configureLocalPreviews } from "../../lib/configureLocalPreviews";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { capsuleSpans, capsuleToken, encodeCapsuleRegistry } from "./composerCapsules";
import { ChatComposer } from "./ChatComposer";
import type { InlineAttachmentSink } from "./useComposerCapsules";
import { DraftStorageFixture } from "../../test/draftStorage.testdata";
import { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { DraftPersistenceContext } from "../../lib/usePersistentDraft";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const path = "/home/owner/.domios-dev/uploads/id-photo.png";
const pixels = "data:image/png;base64,iVBORw0KGgo=";

it.each(["success", "HEIC", "pending", "HTTP 503", "NotReadableError", "HTTP 400", "pending HTTP 400"])("web picker sends immediately and omits failed images without a popup: %s", async (failure) => {
  const uploadedPath = failure === "HEIC" ? path.replace(".png", ".heic") : path;
  vi.stubGlobal("Blob", BrowserBlob);
  vi.stubGlobal("File", BrowserFile);
  vi.stubGlobal("FormData", BrowserFormData);
  if (failure === "HEIC") {
    vi.stubGlobal("createImageBitmap", vi.fn(() => { throw new Error("Renderer must not decode the original"); }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => { throw new Error("Renderer must not rasterize the original"); });
  }
  const sent: string[] = [];
  const previews: string[] = [];
  let requests = 0;
  let reads = 0;
  let completeUpload!: () => void;
  const fetch = vi.fn(async (_url: unknown, options?: RequestInit) => {
    expect(String(_url)).toContain("/api/attachments/upload");
    const body = options?.body as FormData;
    const file = body.get("file") as File;
    expect(body).toBeInstanceOf(FormData);
    expect(file).toBeInstanceOf(Blob);
    expect(file.type).toBe(failure === "HEIC" ? "image/heic" : "image/png");
    expect(file.name).toBe(failure === "HEIC" ? "photo.heic" : "photo.png");
    expect(file.size).toBe(failure.includes("400") ? 0 : 5);
    if (++requests === 1 && failure === "HTTP 503") return new Response("busy", { status: 503 });
    if (failure.startsWith("pending")) await new Promise<void>(resolve => { completeUpload = resolve; });
    if (failure.includes("400")) return Response.json({ error: { code: "empty_attachment", message: "Attachment is empty" } }, { status: 400 });
    return Response.json({ path: uploadedPath, size: 5 });
  });
  const daemon = muxMockFetch(fetch);
  // The browser reads an unreadable picked file while sending the envelope, before the daemon sees it.
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const unreadable = failure === "NotReadableError" && new Headers(init?.headers).get("X-Domios-Mux-Path") === "/api/attachments/upload";
    if (unreadable && ++reads === 1) return Promise.reject(new DOMException("unreadable", "NotReadableError"));
    return daemon(input, init);
  });
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      return { send_id: "sent", tab_id: "picker", state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
    }
    if (command === "read_local_preview_file") {
      previews.push(String(args?.path));
      return { data: pixels, media_type: "image/png" } as T;
    }
    if (["list_agent_providers", "delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  configureLocalPreviews();
  const state: ExtendedState = {
    workspaces: [], tabs: { picker: { id: "picker", pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], active_workspace_id: null, focused_tab_id: null,
    notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
  };
  const store = createMuxStateStore(() => state);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    const [attachments, setAttachments] = useState<string[]>([]);
    const [bubble, setBubble] = useState("");
    const sends = useChatSends("picker");
    return <DraftStorageFixture><MuxStateStoreContext.Provider value={store}><LocalArtifactScope tabId="picker">
      {bubble && <div role="region" aria-label="Sent message"><MessageBubble message={{ id: "sent", type: "user", content: bubble }} userFooter={<><ChatDeliveryState state="sending" /><DroppedUploadNotice tabId="picker" id="sent" names={sends.find(send => send.id === "sent")?.droppedUploads} /></>} /></div>}
      <><AgentRuntimeBanner state={null} onRetry={() => {}} /><ChatComposer tabId="picker" tabProvider={null} pendingPrompt={null}
        attachments={attachments} addAttachments={(paths) => setAttachments((current) => [...current, ...paths])}
        removeAttachment={(path) => setAttachments((current) => current.filter((item) => item !== path))}
        clearAttachments={() => setAttachments([])} handlePasteEvent={() => {}} onWillSendMessage={() => {}}
        addOptimistic={(content) => { addChatSend("picker", { id: "sent", content, sentAtMs: Date.now() }); setBubble(content); return "sent"; }} updateOptimistic={(_id, content) => setBubble(content)}
        observeChatSendStatus={() => {}} showComposerError={(error) => { throw new Error(error); }} /></>
    </LocalArtifactScope></MuxStateStoreContext.Provider></DraftStorageFixture>;
  }
  try {
    await act(async () => root.render(<Harness />));
    const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "Please inspect here");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.setSelectionRange(15, 15);
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="composer-attach-input"]')!;
    const file = new File([failure.includes("400") ? "" : "image"], failure === "HEIC" ? "photo.heic" : "photo.png", { type: failure === "HEIC" ? "image/heic" : "image/png" });
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(fetch.mock.calls.length, host.textContent ?? "").toBe(failure === "NotReadableError" ? 0 : 1);
    if (failure.startsWith("pending")) {
      expect(host.querySelector('[role="status"][aria-label="Uploading photo.png"]')).not.toBeNull();
      expect(host.querySelector('[aria-label="Remove attachment photo.png"]')).not.toBeNull();
      expect(editor.disabled).toBe(false);
    }
    if (failure === "HEIC") await expect(fetch.mock.results[0].value).resolves.toBeInstanceOf(Response);
    if (failure === "HTTP 503" || failure === "NotReadableError") {
      const notice = host.querySelector('[role="status"][aria-label^="Failed attachment"]');
      expect(notice).not.toBeNull();
      expect(host.querySelector('[role="group"][aria-label="Message composer"]')?.contains(notice)).toBe(true);
      expect(editor.value).not.toContain(file.name);
    }
    if (failure === "HTTP 400") {
      expect(host.querySelector('[role="status"][aria-label^="Failed attachment"]')?.getAttribute("title")).toBe("Attachment is empty");
      expect(host.querySelector('[aria-label="Retry attachment photo.png"]')).toBeNull();
    }
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, `${editor.value} after upload`);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(capsuleSpans(editor.value)).toHaveLength(1);
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
    expect(editor.value).toBe("");
    if (failure.startsWith("pending")) {
      expect(sent).toHaveLength(0);
      expect(host.querySelector('[role="status"]')).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "next message");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => completeUpload());
      expect(editor.value).toBe("next message");
    }
    expect(sent).toHaveLength(1);
    if (failure.includes("400")) {
      expect(host.querySelector('[aria-label="Retry omitted attachments"]')).toBeNull();
      expect(host.querySelector('[role="note"]')?.textContent).toContain("Attachment is empty");
      expect(host.textContent).not.toContain("/api/attachments/upload");
      expect(parseAttachmentMarkers(sent[0]).attachments).toEqual([]);
      return;
    }
    const row = host.querySelector('[data-testid="user-bubble-row"]')!;
    const message = row.querySelector('[aria-label="User message"]');
    const delivery = row.querySelector('[role="status"]');
    expect(message).not.toBeNull();
    expect(delivery).not.toBeNull();
    expect(message!.contains(delivery)).toBe(false);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    if (failure !== "success" && failure !== "HEIC" && failure !== "pending") {
      expect(parseAttachmentMarkers(sent[0]).attachments).toEqual([]);
      expect(host.querySelector('button[aria-label="Retry omitted attachments"]')).not.toBeNull();
      expect(row.querySelector('[role="note"]')).not.toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Retry omitted attachments"]')!.click());
      expect(sent).toHaveLength(2);
      expect(parseAttachmentMarkers(sent[1]).attachments.map(item => item.path)).toEqual([path]);
      expect(sent[1]).not.toContain("Please inspect");
      return;
    }
    expect(parseAttachmentMarkers(sent[0]).attachments.map((item) => item.path)).toEqual([uploadedPath]);
    if (failure === "HEIC") {
      expect(parseAttachmentMarkers(sent[0]).attachments[0].kind).toBe("image");
      expect(createImageBitmap).not.toHaveBeenCalled();
      expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
      return;
    }
    expect(sent[0].indexOf(path)).toBeGreaterThan(sent[0].indexOf("inspect"));
    expect(sent[0].indexOf(path)).toBeLessThan(sent[0].indexOf("here"));
    const chip = host.querySelector<HTMLButtonElement>('[aria-label="Sent message"] button[aria-label="Open image id-photo.png"]')!;
    expect(chip.querySelector("img")).toBeNull();
    await act(async () => chip.focus());
    expect(document.querySelector<HTMLImageElement>('[role="region"] img')?.src).toBe(pixels);
    expect(previews).toContain(path);
  } finally {
    await act(async () => root.unmount()); host.remove(); removeChatSend("picker", "sent");
    __setInvokeForTest(null); __setListenForTest(null); vi.unstubAllGlobals(); vi.restoreAllMocks();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function nextMacrotask() {
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
    channel.port2.postMessage(null);
  });
}

function createMemoryDraftPersistence(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return new DraftPersistence({
    read: async () => new Map(values),
    write: async (scope, value) => {
      if (value === null) values.delete(scope);
      else values.set(scope, value);
    },
  });
}

async function mountUploadComposer(tabId: string, persistence: DraftPersistence, handlers: Map<string, Promise<string>>) {
  vi.stubGlobal("Blob", BrowserBlob);
  vi.stubGlobal("File", BrowserFile);
  vi.stubGlobal("FormData", BrowserFormData);
  const sent: string[] = [];
  const fetch = vi.fn(async (_url: unknown, options?: RequestInit) => {
    const file = (options?.body as FormData).get("file") as File;
    const uploadedPath = await handlers.get(file.name)!;
    return Response.json({ path: uploadedPath, size: file.size });
  });
  vi.stubGlobal("fetch", muxMockFetch(fetch));
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_send_text") {
      sent.push(String(args?.text));
      return { send_id: "sent", tab_id: tabId, state: "delivered", ledger_id: "ledger", sequence: 1, retained_from: 0 } as T;
    }
    if (command === "read_local_preview_file") {
      return { data: pixels, media_type: "image/png" } as T;
    }
    if (["list_agent_providers", "delayed_send_list", "cron_list"].includes(command)) return [] as T;
    return { items: [], receiverTargets: {} } as T;
  });
  __setListenForTest(async () => () => {});
  const state: ExtendedState = {
    workspaces: [], tabs: { [tabId]: { id: tabId, pty_id: null, tab_type: "Terminal", title: "Composer", cwd: null } }, teams: [], active_workspace_id: null, focused_tab_id: null,
    notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
  };
  const store = createMuxStateStore(() => state);
  const sink = createRef<InlineAttachmentSink | null>() as { current: InlineAttachmentSink | null };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    const [attachments, setAttachments] = useState<string[]>([]);
    return <DraftPersistenceContext value={persistence}><MuxStateStoreContext.Provider value={store}><LocalArtifactScope tabId={tabId}>
      <ChatComposer tabId={tabId} tabProvider={null} pendingPrompt={null}
        attachments={attachments} addAttachments={(paths) => setAttachments((current) => [...current, ...paths])}
        removeAttachment={(p) => setAttachments((current) => current.filter((item) => item !== p))}
        clearAttachments={() => setAttachments([])} handlePasteEvent={() => {}} onWillSendMessage={() => {}}
        addOptimistic={(content) => { addChatSend(tabId, { id: "sent", content, sentAtMs: Date.now() }); return "sent"; }}
        updateOptimistic={() => {}} observeChatSendStatus={() => {}} showComposerError={(error) => { throw new Error(error); }}
        inlineAttachmentSink={sink} />
    </LocalArtifactScope></MuxStateStoreContext.Provider></DraftPersistenceContext>;
  }
  await act(async () => root.render(<Harness />));
  const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  const cleanup = async () => {
    await act(async () => root.unmount()); host.remove(); removeChatSend(tabId, "sent");
    __setInvokeForTest(null); __setListenForTest(null); vi.unstubAllGlobals(); vi.restoreAllMocks();
  };
  return { host, editor, sink, sent, cleanup };
}

it("keeps all three uploads alive when the second finishes between render and effect of an earlier write and Send fires while the third runs", async () => {
  const d1 = deferred<string>();
  const d2 = deferred<string>();
  const d3 = deferred<string>();
  const handlers = new Map([["a.png", d1.promise], ["b.png", d2.promise], ["c.png", d3.promise]]);
  const persistence = createMemoryDraftPersistence();
  const { host, editor, sink, sent, cleanup } = await mountUploadComposer("race-3", persistence, handlers);
  try {
    let u1!: Promise<string | null | undefined>;
    let u2!: Promise<string | null | undefined>;
    let u3!: Promise<string | null | undefined>;
    // Outside act(), React defers passive useEffect to a MessageChannel macrotask just as in the browser,
    // so resolving upload 2 in microtasks lands strictly between render of the 3-pending raw write and its effect.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      flushSync(() => {
        u1 = sink.current!.upload!(new File(["1"], "a.png", { type: "image/png" }), "a.png");
        u2 = sink.current!.upload!(new File(["2"], "b.png", { type: "image/png" }), "b.png");
        u3 = sink.current!.upload!(new File(["3"], "c.png", { type: "image/png" }), "c.png");
      });
      d2.resolve("/uploads/b.png");
      await u2;
      await nextMacrotask();
      await nextMacrotask();
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(host.querySelector('[role="status"][aria-label^="Failed attachment"]')).toBeNull();
    await act(async () => { d1.resolve("/uploads/a.png"); await u1; });
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
    expect(sent).toHaveLength(0);
    await act(async () => { d3.resolve("/uploads/c.png"); await u3; });
    expect(sent).toHaveLength(1);
    expect(parseAttachmentMarkers(sent[0]).attachments.map((item) => item.path)).toEqual([
      "/uploads/a.png", "/uploads/b.png", "/uploads/c.png",
    ]);
  } finally {
    await cleanup();
  }
});

it("preserves a live upload on external draft adoption while showing interrupted uploads after a reload", async () => {
  const d1 = deferred<string>();
  const persistence = createMemoryDraftPersistence();
  const { host, editor, sink, sent, cleanup } = await mountUploadComposer("external-live", persistence, new Map([["a.png", d1.promise]]));
  try {
    let u1!: Promise<string | null | undefined>;
    await act(async () => {
      u1 = sink.current!.upload!(new File(["1"], "a.png", { type: "image/png" }), "a.png");
    });
    // Simulate another window / checkpoint write carrying image1 as interrupted alongside another capsule.
    await act(async () => {
      persistence.edit("tab-session-chat-capsules:external-live", encodeCapsuleRegistry({
        image1: { label: "image1", kind: "image", path: "", uploadId: 99, displayName: "a.png" },
        image2: { label: "image2", kind: "image", path: "/uploads/other.png" },
      }));
    });
    expect(host.querySelector('[role="status"][aria-label^="Failed attachment"]')).toBeNull();
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
    await act(async () => { d1.resolve("/uploads/a.png"); await u1; });
    expect(sent).toHaveLength(1);
    expect(parseAttachmentMarkers(sent[0]).attachments.map((item) => item.path)).toEqual(["/uploads/a.png"]);
  } finally {
    await cleanup();
  }

  // After a reload (fresh composer instance with no live uploads), a stored unfinished upload shows as interrupted.
  const reloadedPersistence = createMemoryDraftPersistence({
    "tab-session-chat:reload-tab": `${capsuleToken("image1")} `,
    "tab-session-chat-capsules:reload-tab": encodeCapsuleRegistry({
      image1: { label: "image1", kind: "image", path: "", uploadId: 1, displayName: "lost.png" },
    }),
  });
  const reloaded = await mountUploadComposer("reload-tab", reloadedPersistence, new Map());
  try {
    const failed = reloaded.host.querySelector('[role="status"][aria-label^="Failed attachment"]');
    expect(failed).not.toBeNull();
    expect(failed?.getAttribute("title")).toBe("Upload was interrupted. Remove it and attach the file again.");
    expect(reloaded.host.querySelector('[aria-label="Retry attachment lost.png"]')).toBeNull();
  } finally {
    await reloaded.cleanup();
  }
});

it("removing a capsule during an upload omits it without interrupting the remaining live upload", async () => {
  const d1 = deferred<string>();
  const d2 = deferred<string>();
  const persistence = createMemoryDraftPersistence();
  const { host, editor, sink, sent, cleanup } = await mountUploadComposer("remove-live", persistence, new Map([["a.png", d1.promise], ["b.png", d2.promise]]));
  try {
    let u1!: Promise<string | null | undefined>;
    let u2!: Promise<string | null | undefined>;
    await act(async () => {
      u1 = sink.current!.upload!(new File(["1"], "a.png", { type: "image/png" }), "a.png");
      u2 = sink.current!.upload!(new File(["2"], "b.png", { type: "image/png" }), "b.png");
    });
    const removeFirst = host.querySelector<HTMLButtonElement>('button[aria-label="Remove attachment a.png"]');
    expect(removeFirst).not.toBeNull();
    await act(async () => removeFirst!.click());
    await act(async () => { d1.resolve("/uploads/a.png"); await u1; });
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
    await act(async () => { d2.resolve("/uploads/b.png"); await u2; });
    expect(sent).toHaveLength(1);
    expect(parseAttachmentMarkers(sent[0]).attachments.map((item) => item.path)).toEqual(["/uploads/b.png"]);
  } finally {
    await cleanup();
  }
});
