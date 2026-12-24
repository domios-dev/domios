import assert from "node:assert/strict";
import { test } from "node:test";
import { remoteViewerConnectionState, remoteViewerSendUnavailableReason } from "./remoteViewerStatus";

test("an inventory failure leaves the live chat stream usable", () => {
  assert.equal(remoteViewerConnectionState("unreachable", "available", null), null);
  const failedRead = remoteViewerConnectionState("unreachable", "available", "generic");
  assert.equal(failedRead, "generic");
  assert.equal(remoteViewerSendUnavailableReason(failedRead, "peer"), null);
});

test("peer reachability uses route and presence evidence independently of chat failures", () => {
  assert.equal(remoteViewerConnectionState("online", "unavailable", null), "reconnecting");
  assert.equal(remoteViewerConnectionState("unreachable", undefined, null), "reconnecting");
  assert.equal(remoteViewerConnectionState("online", undefined, "unreachable"), "unreachable");
  const routeFailure = remoteViewerConnectionState("online", "available", "unreachable");
  assert.equal(routeFailure, "unreachable");
  assert.ok(remoteViewerSendUnavailableReason(routeFailure, "peer"));
  assert.equal(remoteViewerConnectionState("offline", "available", "generic"), "offline");
});
