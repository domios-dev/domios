import React from "react";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Tab } from "../../lib/types";
import { ChatTranscriptNotices, isClosedChatReadOnly } from "./ChatTranscriptNotices";

const tab: Tab = {
  id: "recovered",
  title: "Recovered conversation",
  tab_type: "Terminal",
  pty_id: null,
  cwd: null,
  backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "previous" },
  boot_stage: "spawn_failed",
};

function renderNotice(boot_failure_reason: string, boot_stage = tab.boot_stage) {
  return renderToStaticMarkup(React.createElement(ChatTranscriptNotices, {
    tab: { ...tab, boot_failure_reason, boot_stage },
    workspaceId: null,
    remote: {
      peerId: undefined,
      blocked: false,
      state: null,
      connectionState: null,
      sendUnavailableReason: null,
      waitState: null,
      canFlushWaiting: false,
      failure: undefined,
      machine: "",
      canRetrySend: false,
      pendingSend: false,
      checking: false,
      expanded: false,
      toggle: () => {},
      checkDelivery: async () => {},
    },
    retrySend: async () => {},
    retryAttachment: () => {},
    attaching: false,
    runtime: { state: null, retry: async () => {} },
    launchedFailure: null,
    starting: false,
    showRuntime: false,
  }));
}

test("a typed closed-chat refusal displays a read-only status without a retry action", () => {
  const reason = JSON.stringify({ code: "chat_backend_closed_context_unavailable", message: "opaque-copy" });
  const notice = renderNotice(reason);
  assert.equal(isClosedChatReadOnly({ ...tab, boot_failure_reason: reason }), true);
  assert.equal(isClosedChatReadOnly({ ...tab, boot_failure_reason: reason, boot_stage: "agent_ready" }), false);
  assert.match(notice, /role="alert"/);
  assert.match(notice, /Recovered chat is read-only/);
  assert.doesNotMatch(notice, /<button/);
  assert.match(renderNotice(`tab_busy_refused: ${reason}`), /Recovered chat is read-only/);
  assert.equal(renderNotice(reason, "agent_ready"), "");
  assert.equal(renderNotice(JSON.stringify({ code: "unrelated", message: "Recovered chat is read-only" })), "");
});
