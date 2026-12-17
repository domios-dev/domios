import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { clearTranscriptWindows } from "./transcriptStore";
import { useChatSession } from "./useChatSession";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AUTHORITY = { source_session_id: "claude-sess-1", session_binding_nonce: "nonce-1" };

function runningBashRow(id = "bash-1"): NormalizedChatMessage {
  return {
    id,
    type: "tool_call",
    toolId: id,
    toolName: "Bash",
    toolStatus: "running",
    toolStartedAtMs: 1_000,
    content: "npm test",
    timestamp: "2026-12-17T00:00:01.000Z",
  };
}

function completedBashRow(id = "bash-1"): NormalizedChatMessage {
  return {
    id,
    type: "tool_call",
    toolId: id,
    toolName: "Bash",
    toolStatus: "completed",
    toolStartedAtMs: 1_000,
    toolCompletedAtMs: 2_000,
    toolExitCode: 0,
    toolResult: "all passed",
    content: "npm test",
    timestamp: "2026-12-17T00:00:02.000Z",
  };
}

function assistantRow(id: string, content: string, timestamp = "2026-12-17T00:00:03.000Z"): NormalizedChatMessage {
  return { id, type: "assistant", content, timestamp };
}

function itemSnapshot(subscriptionId: unknown, messages: NormalizedChatMessage[], start = 0, end = messages.length) {
  return {
    ...AUTHORITY,
    subscription_id: subscriptionId,
    kind: "snapshot",
    offset_kind: "items",
    start_offset: start,
    offset: end,
    pending: false,
    text: "",
    messages,
  };
}

function setDocumentVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  Object.defineProperty(document, "hidden", { value: state === "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("useChatSession connection sync & recovery", () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useChatSession> | undefined;
  let tabSeq = 0;

  function mountSession(tabId: string, active = true) {
    function Harness({ isActive }: { isActive: boolean }) {
      latest = useChatSession({
        tabId,
        agentSessionId: AUTHORITY.source_session_id,
        sessionBindingNonce: AUTHORITY.session_binding_nonce,
        active: isActive,
        retainAttachment: true,
      });
      return null;
    }
    return {
      render: async (isActive = active) => {
        await act(async () => {
          root.render(<Harness isActive={isActive} />);
        });
        await flush();
      },
    };
  }

  beforeEach(() => {
    clearTranscriptWindows();
    setDocumentVisibility("visible");
    latest = undefined;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
    clearTranscriptWindows();
  });

  it("forwards AbortSignal to chat_start and aborts it on unmount", async () => {
    const tabId = `conn-signal-${++tabSeq}`;
    const signals: unknown[] = [];
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      signals.push(args.signal);
      return new Promise(() => {});
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect((signals[0] as AbortSignal).aborted).toBe(false);

    await act(async () => root.unmount());
    expect((signals[0] as AbortSignal).aborted).toBe(true);
    root = createRoot(host);
  });

  it("recovers once when chat_start settles with TimeoutError instead of dropping into failed", async () => {
    const tabId = `conn-timeout-${++tabSeq}`;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) throw new DOMException("The operation timed out.", "TimeoutError");
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-timeout", "Recovered after timeout")]);
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.attachmentState).toBe("attached");

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();

    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });
});
