import { cleanMachineName } from "./machineIdentity";
import { t, msg } from "../i18n";

export type RemoteChatPresence = "online" | "offline" | "not-paired" | "signed-out";
export type RemoteChatState = Exclude<RemoteChatPresence, "online"> | "unreachable" | "refused" | "too-old" | "generic";

export interface RemoteChatFailure {
  status?: number;
  code?: string;
  path?: string;
  raw: string;
  fromPeer?: boolean;
  neverWritten?: boolean;
  at: number;
}

const UNREACHABLE_CODES = new Set([
  "peer_unreachable",
  "peer_unroutable",
  "peer_local_api_unreachable",
  "mesh_transport_nothing_sent",
]);

export function isPeerRouteFailure(failure?: RemoteChatFailure): boolean {
  return failure?.code !== undefined && UNREACHABLE_CODES.has(failure.code);
}

export function isMeshDisabledError(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  const body = (error as { body?: string } | null)?.body ?? "";
  const raw = error instanceof Error ? error.message : String(error);
  return (status === 503 && /mesh networking is disabled/i.test(`${body} ${raw}`))
    || /HTTP 503:\s*mesh networking is disabled/i.test(raw);
}

export function isRemoteMessageAttachmentRefusal(
  failure?: Pick<RemoteChatFailure, "status" | "code" | "path" | "fromPeer"> | null,
): boolean {
  if (!failure) return false;
  if (failure.code === "source_attachment_path") return true;
  return !failure.fromPeer && failure.path === "/api/mesh/relay-to" && failure.status === 422;
}

export function remoteMessageAttachmentError(failure: RemoteChatFailure): string {
  if (failure.code === "source_attachment_path") {
    return t("Attachment could not be transferred to the remote machine; the message was not sent.");
  }
  const detail = failure.raw.replace(/^\/api\/[^\s]+\s+→\s+HTTP\s+\d{3}:\s*/, "").trim();
  return detail || t("Attachment could not be sent to the remote machine.");
}

export function remoteChatState(presence?: RemoteChatPresence, failure?: RemoteChatFailure): RemoteChatState | null {
  if (presence && presence !== "online") return presence;
  if (!failure || isRemoteMessageAttachmentRefusal(failure)) return null;
  const { status, code, fromPeer } = failure;
  if (status === 404 && code === "peer_not_paired") return "not-paired";
  if (status === 403) return "refused";
  if (status === 426 || code === "version_unsupported" || code === "peer_relay_protocol_mismatch") return "too-old";
  if (status === 401 && fromPeer) return "signed-out";
  if (isPeerRouteFailure(failure)) return "unreachable";
  return "generic";
}

export const REMOTE_CHAT_COPY = {
  "not-paired": { label: msg("not paired"), sentence: (name: string) => t("{name} isn't paired with this computer anymore.", { name }), sendReason: (name: string) => t("{name} isn't paired", { name }), action: "mesh" },
  offline: { label: msg("offline"), sentence: (name: string) => t("{name} is offline. Its chat appears here when it's back.", { name }), sendReason: (name: string) => t("{name} is offline", { name }), action: null },
  unreachable: { label: msg("unreachable"), sentence: (name: string) => t("{name} isn't reachable right now.", { name }), sendReason: (name: string) => t("{name} isn't reachable", { name }), action: "retry" },
  "signed-out": { label: msg("signed out"), sentence: (name: string) => t("{name} is signed out. Sign in on {name2} to continue.", { name, name2: name }), sendReason: (name: string) => t("{name} is signed out", { name }), action: null },
  refused: { label: msg("refused"), sentence: (name: string) => t("{name} didn't allow this chat.", { name }), sendReason: (name: string) => t("{name} didn't allow this chat", { name }), action: "mesh" },
  "too-old": { label: msg("update required"), sentence: (name: string) => t("{name} needs an update to open this chat.", { name }), sendReason: (name: string) => t("{name} needs an update", { name }), action: null },
  generic: { label: msg("unavailable"), sentence: () => t("Couldn't open this chat."), sendReason: () => t("Couldn't open this chat"), action: "retry" },
} as const;

export class PeerTabRelayError extends Error {
  constructor(public status: number | undefined, public path: string, message: string,
    public code?: string, public bytesWritten?: boolean, public body = message) {
    super(message);
  }
}

export function peerTabRelayError(reply: {status?: number; data?: unknown; error?: string | null}, path: string, fallback: string): PeerTabRelayError {
  const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : null;
  const data = record(reply.data);
  const refusal = record(data?.error);
  const code = typeof refusal?.code === "string" ? refusal.code : typeof data?.code === "string" ? data.code : undefined;
  const written = typeof refusal?.bytes_written === "boolean" ? refusal.bytes_written
    : typeof data?.bytes_written === "boolean" ? data.bytes_written : undefined;
  const summary = reply.error ?? fallback;
  const body = reply.data == null ? summary : typeof reply.data === "string" ? reply.data : JSON.stringify(reply.data);
  return Object.assign(new PeerTabRelayError(reply.status, path, summary, code, written, body), {cause: reply.data});
}

export function remoteChatFailure(error: unknown, at = Date.now()): RemoteChatFailure {
  const raw = error instanceof Error ? error.message : String(error);
  const transport = error as { status?: number; path?: string; body?: string; code?: string; dispatched?: boolean } | null;
  const printed = raw.match(/(\/api\/[^\s]+) → HTTP (\d{3}):\s*/);
  const httpStatus = typeof transport?.status === "number" && transport.status >= 100 ? transport.status : undefined;
  const status = httpStatus ?? (printed ? Number(printed[2]) : undefined);
  const path = transport?.path ?? printed?.[1];
  const body = transport?.body ?? (printed ? raw.slice(printed[0].length) : raw);
  const relay = error instanceof PeerTabRelayError;
  const fields = (() => {
    try { return JSON.parse(body) as { code?: string; bytes_written?: boolean; error?: { code?: string; bytes_written?: boolean } }; }
    catch { return undefined; }
  })();
  const code = (relay ? error.code : undefined) ?? transport?.code ?? fields?.error?.code ?? fields?.code ?? body.match(/^(\w+):/)?.[1];
  const originRefusal = path === "/api/mesh/relay-to"
    && ((status === 404 && code === "peer_not_paired") || status === 403 || status === 422 || status === 426);
  const localUnavailable = path === "/api/mesh/relay-to" && status === 503
    && (code === "peer_unroutable" || code === "peer_unreachable" || /mesh networking is disabled/i.test(body));
  return { status, path, code, raw, fromPeer: relay,
    neverWritten: relay
      ? error.bytesWritten === false || (error.bytesWritten == null && (code === "peer_relay_not_authorized" || code === "peer_relay_protocol_mismatch" || code === "mesh_transport_nothing_sent"))
      : transport?.dispatched === false || originRefusal || localUnavailable
        || (path === "/api/mesh/relay-to" && ((fields?.error?.bytes_written ?? fields?.bytes_written) === false || code === "mesh_transport_nothing_sent")), at };
}

export function remoteMachineName(peerId: string, ...labels: Array<string | null | undefined>): string {
  return labels.map(label => cleanMachineName(label, peerId)).find(Boolean) ?? t("the other computer");
}
