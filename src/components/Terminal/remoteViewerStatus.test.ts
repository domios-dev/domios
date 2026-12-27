import assert from "node:assert/strict";
import { test } from "node:test";
import {
  remoteViewerConnectionState,
  remoteViewerOfflineNotice,
  remoteViewerSendUnavailableReason,
} from "./remoteViewerStatus";

test("an inventory failure leaves the live chat stream usable", () => {
  assert.equal(remoteViewerConnectionState("unreachable", "available", null), null);
  const failedRead = remoteViewerConnectionState("unreachable", "available", "generic");
  assert.equal(failedRead, "generic");
  assert.equal(remoteViewerSendUnavailableReason(failedRead, "peer"), null);
});

test("reconnecting and unreachable allow sending, offline shows a quiet composer notice, and hard states still refuse", () => {
  assert.equal(remoteViewerConnectionState("online", "unavailable", null), "reconnecting");
  assert.equal(remoteViewerConnectionState("unreachable", undefined, null), "reconnecting");
  assert.equal(remoteViewerConnectionState("online", undefined, "unreachable"), "unreachable");
  const routeFailure = remoteViewerConnectionState("online", "available", "unreachable");
  assert.equal(routeFailure, "unreachable");
  assert.equal(remoteViewerSendUnavailableReason(routeFailure, "Blackstar"), null);
  assert.equal(remoteViewerSendUnavailableReason("reconnecting", "Blackstar"), null);
  assert.equal(remoteViewerSendUnavailableReason("offline", "Blackstar"), null);
  assert.equal(remoteViewerOfflineNotice("offline", "Blackstar"), "Blackstar is offline. Your message stays here until it is back.");
  assert.equal(remoteViewerOfflineNotice("reconnecting", "Blackstar"), null);
  assert.equal(remoteViewerOfflineNotice("unreachable", "Blackstar"), null);
  assert.equal(remoteViewerConnectionState("offline", "available", "generic"), "offline");
  for (const blocked of ["not-paired", "signed-out", "refused", "too-old"] as const) {
    assert.ok(remoteViewerSendUnavailableReason(blocked, "Blackstar"), `${blocked} still refuses send`);
    assert.equal(remoteViewerOfflineNotice(blocked, "Blackstar"), null);
  }
});
