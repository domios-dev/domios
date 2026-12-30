import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { HostTranscriptReader, type HostListState, type HostTranscriptRow } from "@codeterm/chat-core";
import { deliveryState } from "./chatDeliveryModel";
import { readChatSends } from "./chatSendStore";
import { createHostChatPort, type HostChatPort } from "./hostChatPort";
import { createHostChatFrameNotifier } from "./hostChatFrameNotifier";
import { hostChatScope, readHostChatPicture, readLatestHostChatPicture, rememberHostChatPicture, retainHostChatPicture, subscribeHostChatTabPicture } from "./hostChatPictures";
import { hostReceiptIdentity, hostReceiptsForRow, hostRowIdentity } from "./hostReceiptIdentity";

/** Pace an unmatched new user row by at most one frame while a live tab receipt stands below,
 *  so a status naming that row can land before paint and avoid a duplicate-bubble frame. */
function hasStandingUnmatchedReceipt(
  tabId: string,
  sessionId: string | null,
  row: HostTranscriptRow,
  previous: HostListState,
): boolean {
  if (row.type !== "user" || row.inheritedFromSessionId) return false;
  const sends = readChatSends(tabId);
  if (sends.length === 0 || hostReceiptsForRow(sends, row, sessionId).length > 0) return false;
  const candidates = sends.filter(send => {
    if (send.dismissed) return false;
    const sendSession = send.target?.expectedRecipient?.session_id
      ?? send.echoBoundary?.sourceSessionId
      ?? send.status?.system_send?.placement?.sourceSessionId
      ?? null;
    if (sendSession && sessionId && sendSession !== sessionId) return false;
    const state = deliveryState(send);
    if (state === "sending" || state === "queued" || state === "written") return true;
    if (!send.restored && send.status?.state === "submit_unconfirmed" && !send.status.error) return true;
    return state === "delivered" && !send.restored && hostReceiptIdentity(send).length === 1;
  });
  if (candidates.length === 0) return false;
  const represented = new Set<string>();
  for (const existing of previous.rows) {
    for (const key of hostRowIdentity(existing, sessionId)) represented.add(key);
  }
  return candidates.some(send => !hostReceiptIdentity(send).some(key => represented.has(key)));
}

export class HostChatSessionReader {
  private reader: HostTranscriptReader | null = null;
  private release: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private state: HostListState;
  private latestState: HostListState;
  private trustedResume: boolean;

  constructor(
    readonly scope: string,
    private readonly tabId: string,
    readonly port: HostChatPort,
    kept?: HostListState,
    switching = false,
    private readonly sessionId: string | null = null,
  ) {
    const cached = readHostChatPicture(scope);
    const latest = kept?.epoch != null ? kept : switching ? readLatestHostChatPicture(tabId) : cached;
    this.state = { ...(latest.epoch != null ? latest : cached), phase: "empty", failure: null,
      buffered: [], backfills: new Map(), removals: new Map() };
    this.latestState = this.state;
    this.trustedResume = cached.phase === "attached" && this.state.epoch === cached.epoch && this.state.revision === cached.revision;
  }

  snapshot = (): HostListState => this.state;
  latest = (): HostListState => this.reader?.latest() ?? this.latestState;
  subscribe = (changed: () => void): (() => void) => { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; };
  current = (): HostTranscriptReader | null => this.reader;

  open(): void {
    if (this.reader) return;
    const releasePicture = retainHostChatPicture(this.scope, this.tabId);
    const notifier = createHostChatFrameNotifier(this.scope);
    const reader = new HostTranscriptReader(this.port, this.latestState, {
      trustedResume: this.trustedResume,
      notifier,
      deferUnmatchedInput: (row, previous) => hasStandingUnmatchedReceipt(this.tabId, this.sessionId, row, previous),
      onUpdate: (next) => {
        if (this.reader !== reader) return;
        this.latestState = next;
        if (next.phase === "attached") this.trustedResume = true;
        rememberHostChatPicture(this.scope, next);
      },
    });
    this.reader = reader;
    const unsubscribe = reader.subscribe(() => {
      if (this.reader !== reader) return;
      this.state = reader.snapshot();
      for (const listener of this.listeners) listener();
    });
    this.release = () => { unsubscribe(); reader.close(); releasePicture(); };
    void reader.attach();
  }

  close(): void {
    const latest = this.reader?.latest();
    if (latest && latest.phase !== "closed") {
      this.latestState = latest;
      rememberHostChatPicture(this.scope, latest);
    }
    this.reader = null;
    this.release?.(); this.release = null;
  }
}

export function useHostChatReader({ tabId, sessionId, nonce, active, retain = false, paused = false, live = true, switching = false }: {
  tabId: string; sessionId: string | null; nonce: string | null | undefined; active: boolean; retain?: boolean; paused?: boolean; live?: boolean; switching?: boolean;
}) {
  const scope = hostChatScope(tabId, sessionId, nonce);
  const prior = useRef<{ tabId: string; session: HostChatSessionReader } | null>(null);
  const session = useMemo(() => new HostChatSessionReader(scope, tabId, createHostChatPort(tabId),
    prior.current?.tabId === tabId ? prior.current.session.latest() : undefined, switching, sessionId), [scope, tabId, switching, sessionId]);
  prior.current = { tabId, session };
  const activated = useRef<string | null>(null);
  if (active) activated.current = scope;
  const wanted = active || (retain && activated.current === scope);
  const running = !paused && wanted;
  useEffect(() => { if (running) session.open(); return () => session.close(); }, [session, running]);
  useEffect(() => { if (live && running) session.current()?.flush(); }, [session, live, running]);
  const held = useMemo(() => live ? null : session.snapshot(), [session, live]);
  const subscribe = useCallback((changed: () => void) => session.subscribe(held ? () => {} : changed), [session, held]);
  const snapshot = useCallback(() => held ?? session.snapshot(), [session, held]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { scope, state, session, wanted };
}

export function useHostChatPictureReady(tabId: string): boolean {
  const subscribe = useCallback((changed: () => void) => subscribeHostChatTabPicture(tabId, changed), [tabId]);
  const snapshot = useCallback(() => readLatestHostChatPicture(tabId).rows.length > 0, [tabId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
