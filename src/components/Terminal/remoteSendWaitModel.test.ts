import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeliverySend } from "./chatDeliveryModel";
import {
  classifyRemoteWaitAuthority,
  hasEarlierRemoteQueueBarrier,
  isForeignRemoteWait,
  nextRemoteFlushAction,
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
  }

  // Provider, session, or launch nonce mismatch is conversation_changed (never auto-sent).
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
  }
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

test("preparing or claimed head acts as barrier; failed or foreign head never blocks later valid sends", () => {
  const preparing: DeliverySend = { id: "m0", correlationId: "tok-0", content: "upload", sentAtMs: 900, remotePreparing: true, remoteAuthority: baseAuthority };
  const valid = waitingSend("m1", baseAuthority, { ownedLocally: true });
  const foreign = waitingSend("m-for", { ...baseAuthority, account: "acct-other" });
  const failed: DeliverySend = { id: "m-fail", correlationId: "tok-fail", content: "failed", sentAtMs: 950, requestFailed: true, requestError: "upload failed", remoteAuthority: baseAuthority };

  assert.equal(hasEarlierRemoteQueueBarrier([preparing, valid], "m1", () => false, baseAuthority), true);
  assert.equal(nextRemoteFlushAction([preparing, valid], { currentAuthority: baseAuthority, hasWebLock: true, isClaimed: () => false }).kind, "barrier");

  assert.equal(hasEarlierRemoteQueueBarrier([foreign, failed, valid], "m1", () => false, baseAuthority), false);
  const action = nextRemoteFlushAction([foreign, failed, valid], { currentAuthority: baseAuthority, hasWebLock: false, isClaimed: () => false });
  assert.equal(action.kind, "flush");
  if (action.kind === "flush") assert.equal(action.send.id, "m1");
});
