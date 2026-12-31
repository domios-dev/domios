import type { ChatMsg } from "./gen/ChatMsg";
import type { LiveRowAppend } from "./liveRowAppend";

export type HostTranscriptOlder = "available" | "complete" | "lost";
export type HostTranscriptRow = ChatMsg & { id: string; seq: number };
export interface HostTranscriptPage {
  epoch: string;
  revision: number;
  rows: HostTranscriptRow[];
  start: number;
  end: number;
  older: HostTranscriptOlder;
}
export interface HostTranscriptChange {
  epoch: string;
  revision: number;
  upserts: HostTranscriptRow[];
  removals: string[];
  appends: LiveRowAppend[];
}
export type HostTranscriptRead =
  | { kind: "page"; page: HostTranscriptPage }
  | { kind: "changes"; epoch: string; revision: number; changes: HostTranscriptChange[] }
  | HostTranscriptSourceFailure;
export type HostTranscriptSourceUnavailable = "no_source" | "missing" | "unreadable" | "provider_removed";
export interface HostTranscriptSourceFailure {
  kind: "unavailable";
  reason: HostTranscriptSourceUnavailable;
  detail?: string | null;
}
export type HostTranscriptPageResult =
  | { kind: "page"; page: HostTranscriptPage }
  | { kind: "unavailable"; reason: "epoch_changed" | "not_found" | "history_unavailable" | HostTranscriptSourceUnavailable; detail?: string | null };

export function isHostSourceUnavailable(reason: string): reason is HostTranscriptSourceUnavailable {
  return reason === "no_source" || reason === "missing" || reason === "unreadable" || reason === "provider_removed";
}
