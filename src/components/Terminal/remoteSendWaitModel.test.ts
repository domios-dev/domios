import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeliverySend } from "./chatDeliveryModel";
import { capsuleToken, EMPTY_CAPSULES } from "./composerCapsules";
import {
  classifyRemoteWaitAuthority,
  hasEarlierRemoteQueueBarrier,
  hasWaitingMedia,
  isForeignRemoteWait,
  isHiddenRemoteWait,
  nextRemoteFlushAction,
  REMOTE_CHAT_CHANGED_ERROR,
  type RemoteWaitAuthority,
} from "./remoteSendWaitModel";

const baseAuthority: RemoteWaitAuthority = {
  account: "acct-1",
  peerPublicKey: "pk-1",
  pairedAt: "2026-01-01T00:00:00Z",
  tabId: "mesh:blackstar/tab-1",
  providerId: "claude",
  sessionId: "sess-1",
  bindingNonce: "nonce-1",
};

function waitingSend(id: string, authority?: RemoteWaitAuthority, extra: Partial<DeliverySend> = {}): DeliverySend {
  return {
    id,
    correlationId: `tok-${id}`,
    content: id,
    sentAtMs: 1_000,
    remoteFailure: { state: "reconnecting", raw: "reconnecting", at: 1_000, neverWritten: true },
    ...(authority ? { remoteAuthority: authority } : {}),
    ...extra,
  };
}

test("waiting record requires exact account, peer key, pairing, tab, provider, session, and nonce", () => {
  assert.equal(classifyRemoteWaitAuthority(baseAuthority, baseAuthority), "match");
  assert.equal(classifyRemoteWaitAuthority(baseAuthority, null), "pending_identity");

  // Account, peer key, pairing, or tab mismatch is foreign (dropped from view, never sent).
  for (const patch of [
    { account: "acct-2" },
    { account: null },
    { peerPublicKey: "pk-2" },
    { pairedAt: "2026-02-02T00:00:00Z" },
    { tabId: "mesh:blackstar/tab-2" },
  ] as Partial<RemoteWaitAuthority>[]) {
    const current = { ...baseAuthority, ...patch };
    assert.equal(classifyRemoteWaitAuthority(baseAuthority, current), "foreign_identity");
    assert.equal(isForeignRemoteWait(waitingSend("m1", baseAuthority), current), true);
    assert.equal(isHiddenRemoteWait(waitingSend("m1", baseAuthority), current), true);
  }

  // Provider, session, or launch nonce mismatch is conversation_changed (shown with actions, never auto-sent).
  for (const patch of [
    { providerId: "codex" },
    { providerId: null },
    { sessionId: "sess-2" },
    { sessionId: null },
    { bindingNonce: "nonce-2" },
    { bindingNonce: null },
  ] as Partial<RemoteWaitAuthority>[]) {
    const current = { ...baseAuthority, ...patch };
    assert.equal(classifyRemoteWaitAuthority(baseAuthority, current), "conversation_changed");
    assert.equal(isForeignRemoteWait(waitingSend("m1", baseAuthority), current), false);
    assert.equal(isHiddenRemoteWait(waitingSend("m1", baseAuthority), current), false);
  }
});

test("fail closed: unknown or missing current identity hides waiting records without losing data, and never hides local or written sends", () => {
  const waiting = waitingSend("m1", baseAuthority);
  const changed = { id: "m2", correlationId: "tok-2", content: "hi", sentAtMs: 1_000, requestFailed: true, requestError: REMOTE_CHAT_CHANGED_ERROR, remoteAuthority: baseAuthority };
  const localSend: DeliverySend = { id: "m-local", correlationId: "tok-local", content: "local", sentAtMs: 1_000 };
  const written: DeliverySend = {
    id: "m-written", correlationId: "tok-written", content: "written", sentAtMs: 1_000, remoteAuthority: baseAuthority,
    status: { tab_id: baseAuthority.tabId, send_id: "tx-1", correlationId: "tok-written", state: "written", error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 },
  };

  assert.equal(isHiddenRemoteWait(waiting, null), true, "null current identity hides waiting record");
  assert.equal(isHiddenRemoteWait(waiting, undefined), true, "undefined current identity hides waiting record");
  assert.equal(isHiddenRemoteWait(changed, null), true, "null current identity hides changed-chat record");
  assert.equal(isHiddenRemoteWait(waiting, baseAuthority), false, "matching current identity shows waiting record");
  assert.equal(isHiddenRemoteWait(localSend, null), false, "local non-remote send is never hidden");
  assert.equal(isHiddenRemoteWait(written, null), false, "already admitted send is never hidden");
  assert.equal(nextRemoteFlushAction([waiting], { currentAuthority: null, hasWebLock: true, isClaimed: () => false }).kind, "barrier");
});

test("unbound session_id null never matches without the original non-null nonce or saved authority", () => {
  const unbound: RemoteWaitAuthority = { ...baseAuthority, sessionId: null, bindingNonce: "nonce-initial" };
  assert.equal(classifyRemoteWaitAuthority(unbound, unbound), "match");
  assert.equal(classifyRemoteWaitAuthority(unbound, { ...unbound, bindingNonce: "nonce-restarted" }), "conversation_changed");
  assert.equal(classifyRemoteWaitAuthority(unbound, { ...unbound, bindingNonce: null }), "conversation_changed");
  assert.equal(classifyRemoteWaitAuthority({ ...unbound, bindingNonce: null }, { ...unbound, bindingNonce: null }), "conversation_changed");
  assert.equal(classifyRemoteWaitAuthority(undefined, unbound), "conversation_changed");
  assert.equal(classifyRemoteWaitAuthority(undefined, baseAuthority), "conversation_changed");
});

test("only plain text waits; unadmitted sending head blocks while admitted written, failed, or foreign head never blocks", () => {
  const valid = waitingSend("m1", baseAuthority, { ownedLocally: true });
  const withImage = waitingSend("m-img", baseAuthority, {
    ownedLocally: true,
    draft: {
      text: `look ${capsuleToken("image1")}`,
      attachments: [],
      recordedVoiceAttachments: [],
      capsules: { image1: { label: "image1", kind: "image", path: "/tmp/a.png" } },
      reply: null,
    },
  });
  const withFile = waitingSend("m-file", baseAuthority, {
    ownedLocally: true,
    draft: { text: "see file", attachments: ["/tmp/a.txt"], recordedVoiceAttachments: [], capsules: EMPTY_CAPSULES, reply: null },
  });
  const foreign = waitingSend("m-for", { ...baseAuthority, account: "acct-other" });
  const failed: DeliverySend = { id: "m-fail", correlationId: "tok-fail", content: "failed", sentAtMs: 950, requestFailed: true, requestError: "refused", remoteAuthority: baseAuthority };
  const admitted: DeliverySend = {
    id: "m-written", correlationId: "tok-written", content: "already admitted", sentAtMs: 960, remoteAuthority: baseAuthority,
    status: { tab_id: baseAuthority.tabId, send_id: "tx-1", correlationId: "tok-written", state: "written", error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 },
  };
  const inFlight: DeliverySend = { id: "m-inflight", correlationId: "tok-inflight", content: "sending elsewhere", sentAtMs: 970, remoteAuthority: baseAuthority };

  assert.equal(hasWaitingMedia(withImage), true);
  assert.equal(hasWaitingMedia(withFile), true);
  assert.equal(hasWaitingMedia(valid), false);
  assert.equal(nextRemoteFlushAction([withImage, withFile], { currentAuthority: baseAuthority, hasWebLock: true, isClaimed: () => false }).kind, "idle");

  assert.equal(hasEarlierRemoteQueueBarrier([inFlight, valid], "m1", () => false, baseAuthority), true);
  assert.equal(nextRemoteFlushAction([inFlight, valid], { currentAuthority: baseAuthority, hasWebLock: true, isClaimed: () => false }).kind, "barrier");

  assert.equal(hasEarlierRemoteQueueBarrier([foreign, failed, admitted, valid], "m1", () => false, baseAuthority), false);
  assert.equal(hasEarlierRemoteQueueBarrier([admitted], undefined, () => false, baseAuthority), false);
  const action = nextRemoteFlushAction([foreign, failed, admitted, valid], { currentAuthority: baseAuthority, hasWebLock: false, isClaimed: () => false });
  assert.equal(action.kind, "flush");
  if (action.kind === "flush") assert.equal(action.send.id, "m1");
});
