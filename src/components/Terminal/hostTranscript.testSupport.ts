import {
  beginHostAttach,
  createHostList,
  liveRowHash,
  liveRowHashHex,
  receiveHostPage,
  type HostTranscriptChange,
  type HostTranscriptOlder,
  type HostTranscriptPage,
  type HostTranscriptPageResult,
  type HostTranscriptRead,
  type HostTranscriptRow,
  type LiveRowAppend,
  type NormalizedChatMessage,
} from "@codeterm/chat-core";
import { hostChatScope, rememberHostChatPicture, retainHostChatPicture } from "./hostChatPictures";

export const DEFAULT_HOST_EPOCH = "epoch-1";

export function hostRow(
  id: string,
  seq: number,
  content = id,
  extra: Partial<Omit<HostTranscriptRow, "id" | "seq" | "content">> = {},
): HostTranscriptRow {
  return { id, seq, type: "assistant", content, ...extra };
}

export function hostRows(
  messages: readonly (HostTranscriptRow | NormalizedChatMessage)[],
  startSeq = 0,
): HostTranscriptRow[] {
  return messages.map((message, index) => ({
    ...(message as HostTranscriptRow),
    seq: message.seq ?? startSeq + index,
  }));
}

export function hostPage(
  rows: readonly (HostTranscriptRow | NormalizedChatMessage)[],
  options: {
    epoch?: string;
    revision?: number;
    start?: number;
    end?: number;
    older?: HostTranscriptOlder;
    startSeq?: number;
  } = {},
): HostTranscriptPage {
  const normalized = hostRows(rows, options.startSeq ?? options.start ?? 0);
  return {
    epoch: options.epoch ?? DEFAULT_HOST_EPOCH,
    revision: options.revision ?? 1,
    rows: normalized,
    start: options.start ?? 0,
    end: options.end ?? normalized.length,
    older: options.older ?? "complete",
  };
}

export function hostChange(
  revision: number,
  options: {
    epoch?: string;
    upserts?: HostTranscriptRow[];
    removals?: string[];
    appends?: LiveRowAppend[];
  } = {},
): HostTranscriptChange {
  return {
    epoch: options.epoch ?? DEFAULT_HOST_EPOCH,
    revision,
    upserts: options.upserts ?? [],
    removals: options.removals ?? [],
    appends: options.appends ?? [],
  };
}

export function hostAppend(
  id: string,
  seq: number,
  base: string,
  append: string,
  field: LiveRowAppend["field"] = "content",
): LiveRowAppend {
  return {
    id,
    seq,
    field,
    base_len: base.length,
    base_hash: liveRowHashHex(liveRowHash(base)),
    append,
  };
}

export function hostStartPage(
  subscriptionId: unknown,
  page: HostTranscriptPage,
): { subscription_id: unknown; transcript: HostTranscriptRead } {
  return { subscription_id: subscriptionId, transcript: { kind: "page", page } };
}

export function hostStartChanges(
  subscriptionId: unknown,
  epoch: string,
  revision: number,
  changes: HostTranscriptChange[],
): { subscription_id: unknown; transcript: HostTranscriptRead } {
  return {
    subscription_id: subscriptionId,
    transcript: { kind: "changes", epoch, revision, changes },
  };
}

export type HostSourceUnavailableReason =
  | "no_source"
  | "missing"
  | "unreadable"
  | "provider_removed";

export function hostStartPending(
  subscriptionId: unknown,
  epoch: string,
  revision = 0,
): { subscription_id: unknown; pending: true; transcript: HostTranscriptRead } {
  return {
    subscription_id: subscriptionId,
    pending: true,
    transcript: {
      kind: "page",
      page: hostPage([], { epoch, revision, start: 0, end: 0, older: "complete" }),
    },
  };
}

export function hostStartUnavailable(
  subscriptionId: unknown,
  reason: HostSourceUnavailableReason,
  detail?: string,
): {
  subscription_id: unknown;
  transcript: { kind: "unavailable"; reason: HostSourceUnavailableReason; detail?: string };
} {
  return {
    subscription_id: subscriptionId,
    transcript: {
      kind: "unavailable",
      reason,
      ...(detail !== undefined ? { detail } : {}),
    },
  };
}

export function hostBackfillPage(page: HostTranscriptPage): { transcript: HostTranscriptRead } {
  return { transcript: { kind: "page", page } };
}

export function hostPageResult(page: HostTranscriptPage): { transcript: HostTranscriptPageResult } {
  return { transcript: { kind: "page", page } };
}

export function hostPageUnavailable(
  reason: Extract<HostTranscriptPageResult, { kind: "unavailable" }>["reason"],
): { transcript: HostTranscriptPageResult } {
  return { transcript: { kind: "unavailable", reason } };
}

export function hostChatEvent(
  tabId: string,
  change: HostTranscriptChange,
): { tab_id: string; transcript_change: HostTranscriptChange } {
  return { tab_id: tabId, transcript_change: change };
}

export function seedHostPicture(
  tabId: string,
  sessionId: string | null,
  nonce: string | null | undefined,
  page: HostTranscriptPage,
): void {
  const scope = hostChatScope(tabId, sessionId, nonce);
  const initial = beginHostAttach(createHostList());
  const release = retainHostChatPicture(scope, tabId);
  rememberHostChatPicture(scope, receiveHostPage(initial, initial.generation, page));
  release();
}
