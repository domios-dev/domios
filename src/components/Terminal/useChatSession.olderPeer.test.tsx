import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { decideBuildDrift } from "../../lib/buildDriftReload";
import { configureDaemonTransport } from "../../lib/daemonBootstrap";
import { frontendApiCompatible } from "../../lib/frontendApiContract";
import { editFrontendDraft, frontendSignals } from "../../lib/frontendUpdate/appState";
import { readComposerDraft } from "../../lib/frontendUpdate/drafts";
import {
  peerTabRelayError,
  REMOTE_CHAT_COPY,
  remoteChatFailure,
  remoteChatState,
} from "../../lib/remoteChatState";
import {
  readRemoteChatStatus,
  resetRemoteChatStatus,
  updateRemoteChatPeers,
} from "../../lib/remoteChatStatus";
import { bindRemoteTabEventsTransport } from "../../lib/remoteTabEvents";
import { createTransportClient, type TransportClient } from "../../lib/transportClient";
import type { Tab } from "../../lib/types";
import { chatBodyView } from "./chatBodyVisibility";
import { addChatSend, forgetChatSendsInMemory, useChatSendSnapshot } from "./chatSendStore";
import { ChatSetupState } from "./ChatSetupState";
import { ChatStatusScope } from "./ChatStatusScope";
import { ChatStatusStrip } from "./ChatStatusStrip";
import { ChatTranscriptNotices } from "./ChatTranscriptNotices";
import { clearHostChatPictures } from "./hostChatPictures";
import { createHostChatPort } from "./hostChatPort";
import { useChatSession } from "./useChatSession";
import { useRemoteChatNotice } from "./useRemoteChatNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PEER_ID = "peer-old-1255";
const PEER_NAME = "Studio Mac";
const REMOTE_TAB_ID = "remote-tab-1";
const TAB_ID = `mesh:${PEER_ID}/${REMOTE_TAB_ID}`;
const DRAFT_SCOPE = `tab-session-chat:${TAB_ID}`;

const REMOTE_TAB: Tab = {
  id: TAB_ID,
  title: "Remote Claude",
  tab_type: "Terminal",
  pty_id: null,
  cwd: null,
  remote_peer_id: PEER_ID,
  remote_peer_name: PEER_NAME,
  remote_tab_id: REMOTE_TAB_ID,
};

interface StreamHandle {
  receive: Parameters<TransportClient["subscribe"]>[1];
  options: NonNullable<Parameters<TransportClient["subscribe"]>[2]>;
}

function installRemoteCarrier(): StreamHandle[] {
  const streams: StreamHandle[] = [];
  const transport = createTransportClient({ origin: window.location.origin, token: "fixture" });
  bindRemoteTabEventsTransport({
    ...transport,
    subscribe(_path, receive, options = {}) {
      streams.push({ receive, options });
      let ended = false;
      const stop = () => {
        if (!ended) {
          ended = true;
          options.onEnd?.({ reason: "abort" });
        }
      };
      options.signal?.addEventListener("abort", stop, { once: true });
      void Promise.resolve().then(() => {
        if (!options.signal?.aborted) options.onReady?.();
      });
      return stop;
    },
  });
  return streams;
}

function legacyStartReply(subscriptionId: unknown) {
  return {
    kind: "snapshot",
    text: "",
    offset_kind: "bytes",
    start_offset: 0,
    offset: 420,
    pending: false,
    source_missing: false,
    subscription_id: subscriptionId,
    source_session_id: "old-session",
    session_binding_nonce: "old-nonce",
    messages: [{ id: "old-1", type: "assistant", content: "from 1.25.5" }],
  };
}

let host: HTMLDivElement;
let root: Root;
let streams: StreamHandle[];
let latestSession: ReturnType<typeof useChatSession> | undefined;
let latestRemote: ReturnType<typeof useRemoteChatNotice> | undefined;

function RemoteChatHarness({ hosted = false }: { hosted?: boolean }) {
  const { sends } = useChatSendSnapshot(TAB_ID);
  const remote = useRemoteChatNotice(TAB_ID, REMOTE_TAB, sends);
  const session = useChatSession({
    tabId: TAB_ID,
    agentSessionId: "old-session",
    sessionBindingNonce: "old-nonce",
    active: true,
    pauseAttachment: remote.blocked,
  });
  latestSession = session;
  latestRemote = remote;
  const showRemoteState = Boolean(remote.state);
  const view = showRemoteState
    ? ({ kind: "none" } as const)
    : chatBodyView({
      snapshotReady: session.snapshotReady,
      hasTranscript: session.allMessages.length > 0,
      chatLoading: session.loading,
      attachmentError: session.attachmentState === "failed" ? session.error : null,
      unavailable: session.transcriptUnavailable,
      bootView: { kind: "none" },
    });
  const content = (
    <>
      <ChatTranscriptNotices
        tab={REMOTE_TAB}
        workspaceId={null}
        remote={remote}
        hasRows={session.allMessages.length > 0}
        retrySend={async () => {}}
        retryAttachment={session.retry}
        attaching={session.loading}
        runtime={{ state: null, retry: async () => {} }}
        launchedFailure={null}
        starting={!session.snapshotReady}
        showRuntime={false}
      />
      <ChatSetupState tab={REMOTE_TAB} providerName="Claude" view={view} onRetry={session.retry} />
      {!showRemoteState && view.kind === "none" && !session.loading && session.allMessages.length === 0 && (
        <div data-testid="chat-empty-state" />
      )}
      {hosted && <ChatStatusStrip />}
      <div role="log">
        {session.allMessages.map((row) => (
          <article key={row.id} data-message-id={row.id}>{row.content}</article>
        ))}
      </div>
    </>
  );
  return hosted ? <ChatStatusScope>{content}</ChatStatusScope> : content;
}

beforeEach(() => {
  configureDaemonTransport({ origin: window.location.origin, token: "fixture" });
  __setListenForTest(async () => () => {});
  clearHostChatPictures();
  forgetChatSendsInMemory();
  resetRemoteChatStatus();
  editFrontendDraft(DRAFT_SCOPE, "");
  updateRemoteChatPeers({
    local_instance_name: "Desktop",
    paired: [{
      instance_id: PEER_ID,
      instance_name: PEER_NAME,
      addresses: [],
      api_port: 7685,
      public_key: "pk-old",
      paired_at: "2026-01-01T00:00:00Z",
      last_seen: "2026-01-01T00:00:00Z",
      online: true,
      is_primary: false,
      access_level: "full",
      web_ui: null,
      last_active_ms: null,
      relay_protocol_version: 3,
      domios_version: "1.25.5",
    }],
  });
  streams = installRemoteCarrier();
  latestSession = undefined;
  latestRemote = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  __setInvokeForTest(null);
  __setListenForTest(null);
  clearHostChatPictures();
  forgetChatSendsInMemory();
  resetRemoteChatStatus();
  editFrontendDraft(DRAFT_SCOPE, "");
});

describe("mixed-version remote chat (Case A: new window -> old 1.25.5 host)", () => {
  it("shows a peer-named update notice without hanging, crashing, or showing an empty chat when chat_start omits transcript and events omit transcript_change", async () => {
    let starts = 0;
    const commands: string[] = [];
    __setInvokeForTest((async (command: string, args: Record<string, unknown>) => {
      commands.push(command);
      if (command === "chat_start") {
        starts++;
        return legacyStartReply(args.subscriptionId);
      }
      return [];
    }) as never);

    await act(async () => root.render(<RemoteChatHarness hosted />));
    await act(async () => {
      for (const stream of streams) {
        await stream.receive("message", {
          boot: "old-boot",
          seq: 1,
          event_type: `tab-chat-msg-${REMOTE_TAB_ID}`,
          data: {
            tab_id: REMOTE_TAB_ID,
            messages: [{ id: "old-live", type: "assistant", content: "old live delta" }],
          },
        });
      }
    });

    expect(starts).toBe(1);
    expect(latestSession?.loading).toBe(false);
    expect(latestSession?.attachmentState).toBe("failed");
    expect(readRemoteChatStatus(TAB_ID, PEER_ID).state).toBe("too-old");
    expect(host.querySelector('[data-testid="chat-empty-state"]')).toBeNull();
    expect(host.querySelector('[data-testid="chat-recovery-error"]')).toBeNull();
    const notice = host.querySelector('[data-testid="remote-chat-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(PEER_NAME);
    expect(notice?.textContent).toMatch(/update/i);
    expect(host.querySelector('[data-attention="true"]')).toBeNull();
    expect(notice?.querySelector("button, svg")).toBeNull();
    expect(commands.filter(command => /restart|spawn|wake|fresh/.test(command))).toEqual([]);
    expect(latestRemote?.sendUnavailableReason).toContain(PEER_NAME);
    expect(latestRemote?.sendUnavailableReason).toMatch(/update/i);
  });

  it("shows the peer-named update notice when the relay refuses chat_start with 426 version_unsupported", async () => {
    __setInvokeForTest((async (command: string) => {
      if (command === "chat_start") {
        throw peerTabRelayError(
          {
            status: 426,
            data: { code: "version_unsupported", message: `${PEER_NAME} runs an older Domios` },
            error: `${PEER_NAME} runs an older Domios`,
          },
          `/api/tabs/${REMOTE_TAB_ID}/chat-raw/start`,
          "Remote tab unavailable",
        );
      }
      return [];
    }) as never);

    await act(async () => root.render(<RemoteChatHarness />));

    expect(latestSession?.loading).toBe(false);
    expect(latestSession?.attachmentState).toBe("failed");
    expect(readRemoteChatStatus(TAB_ID, PEER_ID).state).toBe("too-old");
    expect(host.querySelector('[data-testid="chat-recovery-error"]')).toBeNull();
    const notice = host.querySelector('[data-testid="remote-chat-notice"]');
    expect(notice?.textContent).toContain(PEER_NAME);
    expect(notice?.textContent).toMatch(/update/i);
  });

  it("keeps own unsent composer draft and undelivered local send when the remote peer runs an older Domios", async () => {
    const draftText = "Still typing this follow-up for Studio Mac";
    const unsentText = "My unsent prompt for Studio Mac";
    editFrontendDraft(DRAFT_SCOPE, draftText);
    addChatSend(TAB_ID, {
      id: "local-unsent-1",
      correlationId: "local-unsent-1",
      content: unsentText,
      sentAtMs: 1_700_000_000_000,
    });
    __setInvokeForTest((async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_start") return legacyStartReply(args.subscriptionId);
      return [];
    }) as never);

    await act(async () => root.render(<RemoteChatHarness />));

    expect(readRemoteChatStatus(TAB_ID, PEER_ID).state).toBe("too-old");
    const notice = host.querySelector('[data-testid="remote-chat-notice"]');
    expect(notice?.textContent).toContain(PEER_NAME);
    expect(latestSession?.allMessages.map((row) => row.content)).toEqual([unsentText]);
    expect(readComposerDraft(frontendSignals.checkpointView().drafts, DRAFT_SCOPE)).toBe(draftText);
    expect(latestRemote?.sendUnavailableReason).toContain(PEER_NAME);
  });

  it("keeps painted rows and the compact notice when a later read requires an update", async () => {
    let starts = 0;
    __setInvokeForTest((async (command: string, args: Record<string, unknown>) => {
      if (command !== "chat_start") return [];
      if (++starts > 1) return legacyStartReply(args.subscriptionId);
      return { subscription_id: args.subscriptionId, transcript: { kind: "page", page: {
        epoch: "current", revision: 1, start: 0, end: 1, older: "complete",
        rows: [{ id: "painted-row", seq: 0, type: "assistant", content: "Already visible" }],
      } } };
    }) as never);
    await act(async () => root.render(<RemoteChatHarness hosted />));
    const row = host.querySelector('[data-message-id="painted-row"]');
    expect(row).not.toBeNull();
    await act(async () => latestSession!.retry());
    expect(host.querySelector('[data-message-id="painted-row"]')).toBe(row);
    expect(host.querySelector('[data-testid="remote-chat-notice"]')).toBeNull();
    const status = host.querySelector<HTMLButtonElement>('[data-attention="true"]');
    expect(status).not.toBeNull();
    await act(async () => status!.click());
    const notice = document.body.querySelector('[data-testid="remote-chat-notice"]');
    expect(notice?.textContent).toContain(PEER_NAME);
    expect(notice?.querySelector("button")).toBeNull();
    expect(host.querySelector('[data-message-id="painted-row"]')).toBe(row);
  });

  it("classifies a lease-matched reply without transcript as typed 426 version_unsupported while preserving lease mismatch", async () => {
    let replyMode: "legacy" | "foreign" = "legacy";
    __setInvokeForTest((async (command: string, args: Record<string, unknown>) => {
      if (command !== "chat_start") return [];
      if (replyMode === "legacy") return legacyStartReply(args.subscriptionId);
      return { subscription_id: "foreign-lease", transcript: { kind: "unavailable", reason: "no_source" } };
    }) as never);

    const port = createHostChatPort(TAB_ID);
    const legacyController = new AbortController();
    const unsubLegacy = await port.subscribe(() => {}, legacyController.signal, () => {});
    let legacyError: unknown;
    try {
      await port.page(legacyController.signal, null);
    } catch (error) {
      legacyError = error;
    } finally {
      unsubLegacy();
    }
    const parsedLegacy = remoteChatFailure(legacyError);
    expect(parsedLegacy.status).toBe(426);
    expect(parsedLegacy.code).toBe("version_unsupported");
    expect(remoteChatState("online", parsedLegacy)).toBe("too-old");

    replyMode = "foreign";
    const foreignController = new AbortController();
    const unsubForeign = await port.subscribe(() => {}, foreignController.signal, () => {});
    let foreignError: unknown;
    try {
      await port.page(foreignController.signal, null);
    } catch (error) {
      foreignError = error;
    } finally {
      unsubForeign();
    }
    expect(foreignError instanceof Error ? foreignError.message : String(foreignError)).toMatch(/does not belong/);
    expect(remoteChatState("online", remoteChatFailure(foreignError))).toBe("generic");
  });

  it("sends hostTranscript: true on start and exact-ID page invokes while keeping stop marker-free", async () => {
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    const page = { epoch: "epoch-1", revision: 1, rows: [], start: 0, end: 0, older: "complete" as const };
    __setInvokeForTest((async (command: string, args: Record<string, unknown> = {}) => {
      calls.push({ command, args });
      if (command === "chat_start") return { subscription_id: args.subscriptionId, transcript: { kind: "page", page } };
      if (command === "chat_page") return { transcript: { kind: "page", page } };
      return [];
    }) as never);

    const port = createHostChatPort(TAB_ID);
    const controller = new AbortController();
    const unsub = await port.subscribe(() => {}, controller.signal, () => {});
    try {
      await port.page(controller.signal, null);
      await port.around("row-1", "epoch-1", controller.signal);
      await port.backfill(10, "epoch-1", controller.signal, "row-1");
    } finally {
      unsub();
    }

    expect(calls.find((c) => c.command === "chat_start")?.args.hostTranscript).toBe(true);
    const pageCalls = calls.filter((c) => c.command === "chat_page");
    expect(pageCalls).toHaveLength(2);
    expect(pageCalls.every((c) => c.args.hostTranscript === true)).toBe(true);
    expect(calls.find((c) => c.command === "chat_stop")?.args).not.toHaveProperty("hostTranscript");
  });
});

describe("mixed-version contracts (Case B: old 1.25.5 bundle/window -> new 1.25.6 host)", () => {
  it("flags an old 1.25.5 bundle (API 4) for reload against the new host (API 5), even on a signed release page", () => {
    const oldContract = { version: "1.25.5", minApiVersion: 4, maxApiVersion: 4 };
    expect(frontendApiCompatible(5, oldContract)).toBe(false);
    expect(decideBuildDrift({
      isWeb: true,
      releasePage: true,
      relayedTrigger: false,
      loadedBuild: "old1255",
      origin: "http://fixture.invalid",
      daemon: { kind: "health", build: "new1256", apiCompatible: frontendApiCompatible(5, oldContract) },
      visible: true,
      record: null,
      now: 1,
    })).toEqual({ action: "banner", reason: "api" });
  });

  it("maps a host 426 version_unsupported refusal for an old remote window to the peer-named update notice", () => {
    const error = peerTabRelayError(
      {
        status: 426,
        data: { code: "version_unsupported", message: "Chat transcript protocol requires an updated Domios" },
        error: "Chat transcript protocol requires an updated Domios",
      },
      `/api/tabs/${REMOTE_TAB_ID}/chat-raw/start`,
      "Remote tab unavailable",
    );
    const state = remoteChatState("online", remoteChatFailure(error));
    expect(state).toBe("too-old");
    expect(REMOTE_CHAT_COPY["too-old"].sentence(PEER_NAME)).toContain(PEER_NAME);
    expect(REMOTE_CHAT_COPY["too-old"].sentence(PEER_NAME)).toMatch(/update/i);
  });
});
