import type { HostTranscriptChange, HostTranscriptPage, HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";

/** Fake owning host for the mounted-window proofs; source positions never enter the window as placement guesses. */
export class MountedHostSource {
  private revision = 1;
  private sequences = new Map<string, number>();
  private positions = new Map<string, number>();
  private changed: ((change: HostTranscriptChange) => void) | undefined;
  private initial!: HostTranscriptPage;
  older: (before: number, signal: AbortSignal) => Promise<HostTranscriptPage> = async () => this.history([], 0, 0);

  constructor(readonly tabId: string) {}

  private rows(messages: readonly NormalizedChatMessage[], first: number): HostTranscriptRow[] {
    return messages.map((message, index) => {
      const seq = this.sequences.get(message.id) ?? message.seq ?? first + index;
      this.sequences.set(message.id, seq);
      return { ...message, inheritedFromSessionId: message.inheritedFromSessionId ?? undefined,
        segments: message.segments ?? undefined, pluginIconSvg: message.pluginIconSvg ?? undefined, seq };
    });
  }

  seed(messages: readonly NormalizedChatMessage[], start: number, end: number): void {
    this.initial = this.history(messages, start, end);
  }

  history(messages: readonly NormalizedChatMessage[], start: number, end: number): HostTranscriptPage {
    messages.forEach((message, index) => this.positions.set(message.id, start + index * (end - start) / messages.length));
    return { epoch: "mounted-host-visit", revision: this.revision, rows: this.rows(messages, start), start, end,
      older: start === 0 ? "complete" : "available" };
  }

  upsert(messages: readonly NormalizedChatMessage[]): void {
    const first = Math.max(-1, ...this.sequences.values()) + 1;
    this.changed?.({ epoch: "mounted-host-visit", revision: ++this.revision, upserts: this.rows(messages, first), removals: [], appends: [] });
  }

  install(): void {
    clearHostChatPictures(); setEventStreamId("mounted-fixture-carrier");
    __setListenForTest((async (name: string, callback: (event: { payload: unknown }) => void) => {
      if (name === `tab-chat-msg-${this.tabId}`) this.changed = change => callback({ payload: { tab_id: this.tabId, transcript_change: change } });
      return () => {};
    }) as Parameters<typeof __setListenForTest>[0]);
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") return { transcript: { kind: "page", page: this.initial }, subscription_id: args?.subscriptionId };
      if (command === "chat_page") {
        const target = args?.target as { kind?: string; id?: string } | undefined;
        const before = target?.id == null ? undefined : this.positions.get(target.id);
        if (target?.kind !== "before" || before == null) throw new Error("Expected a loaded canonical Before target");
        return { transcript: { kind: "page", page: await this.older(before, args?.signal as AbortSignal) } };
      }
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);
  }

  close(): void {
    this.changed = undefined; clearHostChatPictures(); setEventStreamId(null);
    __setListenForTest(null); __setInvokeForTest(null);
  }
}
