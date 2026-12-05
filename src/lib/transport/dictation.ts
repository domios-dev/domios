import { baseDaemonTransport } from "../daemonBootstrap";
import { assertWebRequestContext, IS_WEB, relayTarget, webRequestContext } from "../webApi";
import { createTransportClient, decodeTransportResponse } from "../transportClient";
import { classifyTabTarget, parseCompositeTabId } from "../remoteTabTransport";
import type { DictationStart } from "../../../gen/DictationStart";
import type { DictationStartResult } from "../../../gen/DictationStartResult";
import type { DictationUpdate } from "../../../gen/DictationUpdate";

export const DICTATION_PCM_BYTES = 16_000;
const SECURE_OWNER_REASON = "Live dictation needs a direct secure (HTTPS) Domios owner window.";
const INVALID_REMOTE_REASON = "Invalid remote tab target for dictation.";

interface DictationTarget {
  tabId: string;
  remotePeerId?: string;
}

function resolveDictationTarget(tabId: string, relayPeerId: string | null): DictationTarget {
  const parsed = parseCompositeTabId(tabId);
  if (parsed) return { tabId: parsed.remoteTabId, remotePeerId: parsed.peerId };
  if (classifyTabTarget(tabId).kind === "invalid-remote") throw new Error(INVALID_REMOTE_REASON);
  return relayPeerId ? { tabId, remotePeerId: relayPeerId } : { tabId };
}

export function remoteDictationUnavailable(tabId?: string): string | null {
  if (classifyTabTarget(tabId).kind === "invalid-remote") return INVALID_REMOTE_REASON;
  if (IS_WEB && !window.isSecureContext) return SECURE_OWNER_REASON;
  return null;
}

export function createDictationTransport(session: string, tabId: string) {
  const unavailable = remoteDictationUnavailable(tabId);
  if (unavailable) throw new Error(unavailable);
  const initialRelayPeerId = relayTarget()?.id ?? null;
  const target = resolveDictationTarget(tabId, initialRelayPeerId);
  const owner = baseDaemonTransport();
  const generation = webRequestContext();
  const token = owner.currentToken();
  const origin = owner.origin();
  if (!token || (IS_WEB && (!window.isSecureContext || window.location.origin !== origin))) {
    throw new Error(SECURE_OWNER_REASON);
  }
  // Keep redirect and unload semantics intact by using the direct daemon client.
  const client = createTransportClient({ origin, token: () => owner.currentToken() === token ? token : null });
  const path = `/api/dictation/${encodeURIComponent(session)}`;
  const assertCurrent = () => {
    assertWebRequestContext(generation);
    if ((relayTarget()?.id ?? null) !== initialRelayPeerId || baseDaemonTransport() !== owner || owner.currentToken() !== token) {
      throw new DOMException("Dictation connection changed", "AbortError");
    }
  };
  async function post<T>(endpoint: string, body: string | ArrayBuffer, signal: AbortSignal, binary = false): Promise<T> {
    assertCurrent();
    const res = await client.request!(endpoint, {
      method: "POST", body, signal, redirect: "error",
      headers: binary ? { "content-type": "application/octet-stream" } : undefined,
    }, true);
    const text = await res.text();
    assertCurrent();
    if (!res.ok) throw new Error(text.slice(0, 500) || "The dictation service did not accept the request.");
    return decodeTransportResponse<T>(res.status, endpoint, text, res.headers.get("content-type"));
  }
  async function update(sequence: number, body: string | ArrayBuffer, final: boolean, signal: AbortSignal) {
    const endpoint = `${path}/${final ? "finish" : "frame"}/${sequence}`;
    const result = await post<DictationUpdate & { priorCommitted?: string[]; stopReason?: string }>(endpoint, body, signal, !final);
    if (!result || result.session !== session || result.sequence !== sequence || result.final !== final
      || typeof result.committed !== "string" || typeof result.provisional !== "string"
      || (result.priorCommitted !== undefined && (!Array.isArray(result.priorCommitted)
        || result.priorCommitted.some(segment => typeof segment !== "string")))
      || (result.stopReason !== undefined && typeof result.stopReason !== "string")) {
      throw new Error("The daemon returned an invalid dictation update.");
    }
    return { update: result, stopReason: result.stopReason };
  }
  return {
    async start(signal?: AbortSignal) {
      const payload: DictationStart = target.remotePeerId
        ? { session, tabId: target.tabId, remotePeerId: target.remotePeerId }
        : { session, tabId: target.tabId };
      const timeout = AbortSignal.timeout(20_000);
      const startSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return await post<DictationStartResult>("/api/dictation/start", JSON.stringify(payload), startSignal);
    },
    frame(sequence: number, audio: ArrayBuffer, signal: AbortSignal) {
      return update(sequence, audio, false, signal);
    },
    finish(sequence: number, signal: AbortSignal) {
      return update(sequence, "{}", true, signal);
    },
    async cancel() {
      if (owner.currentToken() !== token) return;
      await client.request!(`${path}/cancel`, {
        method: "POST", body: "{}", keepalive: true, signal: AbortSignal.timeout(5000), redirect: "error",
      }, true);
    },
  };
}
