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
  | { kind: "changes"; epoch: string; revision: number; changes: HostTranscriptChange[] };
export type HostTranscriptPageResult =
  | { kind: "page"; page: HostTranscriptPage }
  | { kind: "unavailable"; reason: "epoch_changed" | "not_found" | "history_unavailable" };
