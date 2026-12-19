import { useEffect, useRef, useState } from "react";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import {
  requestRemoteWorkspaceAppFrame,
  revokeRemoteWorkspaceAppFrame,
  type RemoteAppFrameResponse,
} from "../../lib/workspaceApps";
import {
  describeRemoteFrameError,
  isRemoteFrameNotFoundError,
  remoteFrameRenewDelayMs,
} from "./remoteAppFrameModel";

const RENEW_RETRY_MS = 15_000;

export interface RemoteAppFrameSession {
  ticket: string;
  url: string;
  baseUrl: string;
  expiresAt: number;
  ttlMs: number;
  nonce: string;
  /** Changes only when a new ticket is minted (never on in-place renewal). */
  sessionKey: number;
}

export interface UseRemoteAppFrameOptions {
  enabled: boolean;
  appId: string;
  appTitle: string;
  peerId: string | null;
  entry: string | null;
  reloadNonce: number;
}

export interface UseRemoteAppFrameResult {
  session: RemoteAppFrameSession | null;
  error: string | null;
  loading: boolean;
}

export function useRemoteAppFrame({
  enabled,
  appId,
  appTitle,
  peerId,
  entry,
  reloadNonce,
}: UseRemoteAppFrameOptions): UseRemoteAppFrameResult {
  const [session, setSession] = useState<RemoteAppFrameSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const sessionSeqRef = useRef(0);
  const appTitleRef = useRef(appTitle);
  appTitleRef.current = appTitle;

  useEffect(() => {
    if (!enabled) {
      setSession(null);
      setError(null);
      setLoading(false);
      return;
    }

    let disposed = false;
    let active: RemoteAppFrameSession | null = null;
    let renewTimer: ReturnType<typeof setTimeout> | null = null;
    let renewInFlight: Promise<void> | null = null;
    let mintInFlight: Promise<void> | null = null;
    const revokedTickets = new Set<string>();

    const clearRenewTimer = () => {
      if (renewTimer !== null) {
        clearTimeout(renewTimer);
        renewTimer = null;
      }
    };

    const revokeOnce = (ticket: string) => {
      if (!ticket || revokedTickets.has(ticket)) return;
      revokedTickets.add(ticket);
      revokeRemoteWorkspaceAppFrame(appId, ticket);
    };

    const adoptMinted = (res: RemoteAppFrameResponse) => {
      sessionSeqRef.current += 1;
      const next: RemoteAppFrameSession = {
        ticket: res.ticket,
        url: res.url,
        baseUrl: res.base_url,
        expiresAt: res.expires_at,
        ttlMs: res.ttl_ms,
        nonce: res.nonce,
        sessionKey: sessionSeqRef.current,
      };
      active = next;
      setSession(next);
      setError(null);
      setLoading(false);
      scheduleRenew(next.expiresAt, next.ttlMs);
    };

    const scheduleRenew = (expiresAt: number, ttlMs: number) => {
      clearRenewTimer();
      if (disposed) return;
      const delay = remoteFrameRenewDelayMs(expiresAt, ttlMs);
      renewTimer = setTimeout(() => {
        renewTimer = null;
        void renewActive();
      }, delay);
    };

    const scheduleRetry = () => {
      clearRenewTimer();
      if (disposed) return;
      renewTimer = setTimeout(() => {
        renewTimer = null;
        void renewActive();
      }, RENEW_RETRY_MS);
    };

    const mintFresh = async (): Promise<void> => {
      if (disposed) return;
      if (mintInFlight) return mintInFlight;
      clearRenewTimer();
      setLoading(true);
      setError(null);
      const previousTicket = active?.ticket ?? null;
      const run = requestRemoteWorkspaceAppFrame(appId, {
        peer_id: peerId,
        entry: peerId ? entry : null,
      })
        .then((res) => {
          if (disposed) {
            revokeOnce(res.ticket);
            return;
          }
          if (previousTicket && previousTicket !== res.ticket) {
            revokeOnce(previousTicket);
          }
          adoptMinted(res);
        })
        .catch((err: unknown) => {
          if (disposed) return;
          active = null;
          setSession(null);
          setLoading(false);
          setError(describeRemoteFrameError(err, appTitleRef.current));
        })
        .finally(() => {
          if (mintInFlight === run) mintInFlight = null;
        });
      mintInFlight = run;
      return run;
    };

    const renewActive = async (): Promise<void> => {
      if (disposed) return;
      const current = active;
      if (!current) {
        if (!mintInFlight) void mintFresh();
        return;
      }
      if (renewInFlight) return renewInFlight;
      const currentTicket = current.ticket;
      const run = requestRemoteWorkspaceAppFrame(appId, {
        peer_id: peerId,
        ticket: currentTicket,
        entry: peerId ? entry : null,
      })
        .then((res) => {
          if (disposed) return;
          if (!active || active.ticket !== currentTicket) return;
          if (res.ticket !== currentTicket || res.nonce !== active.nonce || res.url !== active.url) {
            // Daemon issued a replacement ticket; adopt cleanly so the frame reloads with it.
            adoptMinted(res);
            return;
          }
          const extended: RemoteAppFrameSession = {
            ...active,
            expiresAt: res.expires_at,
            ttlMs: res.ttl_ms,
          };
          active = extended;
          setSession(extended);
          scheduleRenew(extended.expiresAt, extended.ttlMs);
        })
        .catch((err: unknown) => {
          if (disposed) return;
          if (!active || active.ticket !== currentTicket) return;
          if (isRemoteFrameNotFoundError(err)) {
            // Ticket closed, revoked, or past the 24h dormant window: re-mint and reload.
            active = null;
            void mintFresh();
            return;
          }
          // Transient network failure: keep the live frame intact and retry when reachable.
          scheduleRetry();
        })
        .finally(() => {
          if (renewInFlight === run) renewInFlight = null;
        });
      renewInFlight = run;
      return run;
    };

    // Wake dormant tickets immediately before the app's own requests can fail.
    const onWake = () => {
      if (disposed) return;
      void renewActive();
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        onWake();
      }
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted && active) revokeOnce(active.ticket);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onWake);
    window.addEventListener("online", onWake);
    window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, onWake);
    window.addEventListener("pagehide", onPageHide);

    setSession(null);
    void mintFresh();

    return () => {
      disposed = true;
      clearRenewTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onWake);
      window.removeEventListener("online", onWake);
      window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, onWake);
      window.removeEventListener("pagehide", onPageHide);
      if (active) {
        revokeOnce(active.ticket);
        active = null;
      }
    };
  }, [enabled, appId, peerId, entry, reloadNonce]);

  return { session, error, loading };
}
