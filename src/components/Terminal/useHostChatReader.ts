import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { HostTranscriptReader, type HostListState } from "@codeterm/chat-core";
import { createHostChatPort, type HostChatPort } from "./hostChatPort";
import { hostChatScope, readHostChatPicture, rememberHostChatPicture, retainHostChatPicture, subscribeHostChatPicture } from "./hostChatPictures";

export class HostChatSessionReader {
  private reader: HostTranscriptReader | null = null;
  private release: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private state: HostListState;

  constructor(readonly scope: string, private readonly tabId: string, readonly port: HostChatPort) {
    this.state = { ...readHostChatPicture(scope), phase: "empty" };
  }

  snapshot = (): HostListState => this.state;
  subscribe = (changed: () => void): (() => void) => { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; };
  current = (): HostTranscriptReader | null => this.reader;

  open(): void {
    if (this.reader) return;
    const releasePicture = retainHostChatPicture(this.scope, this.tabId);
    const reader = new HostTranscriptReader(this.port, this.state);
    this.reader = reader;
    const unsubscribe = reader.subscribe(() => {
      if (this.reader !== reader) return;
      this.state = reader.snapshot();
      rememberHostChatPicture(this.scope, this.state);
      for (const listener of this.listeners) listener();
    });
    this.release = () => { unsubscribe(); reader.close(); releasePicture(); };
    void reader.attach();
  }

  close(): void {
    this.reader = null;
    this.release?.(); this.release = null;
  }
}

export function useHostChatReader({ tabId, sessionId, nonce, active, retain = false, paused = false, live = true }: {
  tabId: string; sessionId: string | null; nonce: string | null | undefined; active: boolean; retain?: boolean; paused?: boolean; live?: boolean;
}) {
  const scope = hostChatScope(tabId, sessionId, nonce);
  const bindingNonce = nonce ?? null;
  const session = useMemo(() => new HostChatSessionReader(scope, tabId, createHostChatPort(tabId, sessionId, bindingNonce)), [scope, tabId, sessionId, bindingNonce]);
  const activated = useRef<string | null>(null);
  if (active) activated.current = scope;
  const running = !paused && (active || (retain && activated.current === scope));
  useEffect(() => { if (running) session.open(); return () => session.close(); }, [session, running]);
  const held = useMemo(() => live ? null : session.snapshot(), [session, live]);
  const subscribe = useCallback((changed: () => void) => session.subscribe(held ? () => {} : changed), [session, held]);
  const snapshot = useCallback(() => held ?? session.snapshot(), [session, held]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { scope, state, session };
}

export function useHostChatPictureReady(scope: string): boolean {
  const subscribe = useCallback((changed: () => void) => subscribeHostChatPicture(scope, changed), [scope]);
  const snapshot = useCallback(() => readHostChatPicture(scope).epoch != null && readHostChatPicture(scope).rows.length > 0, [scope]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
