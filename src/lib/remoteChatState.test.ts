import { describe, expect, finish, it } from "../test/standaloneTest";
import {
  isMeshDisabledError,
  isRemoteMessageAttachmentRefusal,
  PeerTabRelayError,
  remoteChatFailure,
  remoteChatState,
  remoteMachineName,
  remoteMessageAttachmentError,
} from "./remoteChatState";
import { MuxAdmissionError, OutcomeUnknown, RetryableMuxError } from "./streamMux";
import { TransportError } from "./transportClient";
import { readRemoteChatStatus, recoverRemoteChatRoute, resetRemoteChatStatus, setRemoteChatFailure } from "./remoteChatStatus";

const relay = (status: number, code?: string, bytesWritten?: boolean) =>
  remoteChatFailure(new PeerTabRelayError(status, "/api/mesh/relay-to", "opaque", code, bytesWritten), 1);

describe("remote chat state", () => {
  for (const [label, failure, state] of [
    ["removed", remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 404: peer_not_paired: opaque")), "not-paired"],
    ["refused", relay(403), "refused"],
    ["old HTTP", relay(426), "too-old"],
    ["old protocol", relay(400, "version_unsupported"), "too-old"],
    ["protocol mismatch", relay(426, "peer_relay_protocol_mismatch"), "too-old"],
    ["signed out", relay(401), "signed-out"],
    ["network", remoteChatFailure(new TypeError("Failed to fetch")), "generic"],
    ["refused connection", remoteChatFailure(new Error("connection refused")), "generic"],
    ["timeout", remoteChatFailure(new Error("request timed out")), "generic"],
    ["relay 5xx", relay(503), "generic"],
    ["late relay", relay(504, "relay_delivery_deadline_exceeded"), "generic"],
    ["retryable mux", remoteChatFailure(new RetryableMuxError("/api/mesh/relay-to", "Mux connection lost")), "generic"],
    ["mux admission", remoteChatFailure(new MuxAdmissionError("/api/mesh/relay-to")), "generic"],
    ["outcome unknown", remoteChatFailure(new OutcomeUnknown("POST", "/api/mesh/relay-to")), "generic"],
    ["admission unknown", remoteChatFailure(new Error("admission_unknown: send request is still unconfirmed")), "generic"],
    ["mesh disabled", remoteChatFailure(new TransportError(503, "/api/mesh/relay-to", "Mesh networking is disabled")), "generic"],
    ["missing peer route", relay(503, "peer_unroutable"), "unreachable"],
    ["peer disconnected", relay(503, "peer_unreachable"), "unreachable"],
    ["peer daemon connection refused", relay(502, "peer_local_api_unreachable"), "unreachable"],
    ["connect failed nothing sent", relay(502, "mesh_transport_nothing_sent", false), "unreachable"],
    ["missing tab", relay(404), "generic"],
    ["local auth", remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 401: opaque")), "generic"],
    ["unknown", relay(400), "generic"],
  ] as const) {
    it(label, () => expect(remoteChatState("online", failure)).toBe(state));
  }
  it("uses known presence before any request", () => {
    expect(remoteChatState("offline", relay(503))).toBe("offline");
    expect(remoteChatState("not-paired")).toBe("not-paired");
    expect(remoteChatState("signed-out")).toBe("signed-out");
    expect(remoteChatState("online")).toBe(null);
    expect(remoteChatState()).toBe(null);
  });
  it("holds an explicit route failure through deadlines until fresh route evidence", () => {
    const tab = "mesh:peer/tab";
    resetRemoteChatStatus();
    try {
      setRemoteChatFailure(tab, relay(503, "peer_unroutable"));
      setRemoteChatFailure(tab, remoteChatFailure(new Error("request timed out"), 2));
      expect(readRemoteChatStatus(tab, "peer").state).toBe("unreachable");
      recoverRemoteChatRoute(tab);
      expect(readRemoteChatStatus(tab, "peer").state).toBe(null);
      setRemoteChatFailure(tab, remoteChatFailure(new Error("request timed out"), 3));
      recoverRemoteChatRoute(tab);
      expect(readRemoteChatStatus(tab, "peer").state).toBe("generic");
    } finally {
      resetRemoteChatStatus();
    }
  });
  it("only trusts evidence that no write happened", () => {
    expect(relay(504, "mesh_transport_submit_unconfirmed").neverWritten).toBe(false);
    expect(relay(502, "mesh_transport_nothing_sent", false).neverWritten).toBe(true);
    expect(relay(502, "mesh_transport_nothing_sent").neverWritten).toBe(true);
    expect(relay(502, "mesh_transport_nothing_sent", true).neverWritten).toBe(false);
    expect(relay(403, "peer_relay_not_authorized", true).neverWritten).toBe(false);
    expect(relay(403, "peer_relay_not_authorized", false).neverWritten).toBe(true);
    expect(remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 404: peer_not_paired: opaque")).neverWritten).toBe(true);
    expect(remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 422: source_attachment_path: opaque")).neverWritten).toBe(true);
    expect(remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 502: opaque")).neverWritten).toBe(false);
    expect(remoteChatFailure(new MuxAdmissionError("/api/mesh/relay-to")).neverWritten).toBe(true);
    expect(remoteChatFailure(new OutcomeUnknown("POST", "/api/mesh/relay-to")).neverWritten).toBe(false);
    expect(remoteChatFailure(new TransportError(503, "/api/mesh/relay-to", "Mesh networking is disabled")).neverWritten).toBe(true);
    expect(isMeshDisabledError(new TransportError(503, "/api/mesh/peers", "Mesh networking is disabled"))).toBe(true);
    expect(isMeshDisabledError(new TransportError(503, "/api/mesh/peers", "peer_unroutable"))).toBe(false);
  });
  it("keeps origin 422 attachment refusals out of whole-chat unavailable state", () => {
    const sourcePath = remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 422: source_attachment_path: opaque"));
    const originArtifact = remoteChatFailure(new Error("/api/mesh/relay-to → HTTP 422: Artifact refused: private_path"));
    const peer422 = relay(422, "invalid_payload");
    expect(isRemoteMessageAttachmentRefusal(sourcePath)).toBe(true);
    expect(isRemoteMessageAttachmentRefusal(originArtifact)).toBe(true);
    expect(isRemoteMessageAttachmentRefusal(peer422)).toBe(false);
    expect(remoteChatState("online", sourcePath)).toBe(null);
    expect(remoteChatState("online", originArtifact)).toBe(null);
    expect(remoteChatState("online", peer422)).toBe("generic");
    expect(remoteMessageAttachmentError(sourcePath)).not.toContain("/api/mesh/relay-to");
    expect(remoteMessageAttachmentError(originArtifact)).toBe("Artifact refused: private_path");
  });
  it("names the machine from the peer, tab or fallback", () => {
    const id = "cea6e137-dead-dead-dead-aabbccddeeff";
    expect(remoteMachineName(id, "ROG", "Old label")).toBe("ROG");
    expect(remoteMachineName(id, id, "Old label")).toBe("Old label");
    expect(remoteMachineName(id, id, " ")).toBe("the other computer");
  });
});

finish();
