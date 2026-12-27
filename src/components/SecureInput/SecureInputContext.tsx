import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Lock } from "lucide-react";
import { t } from "../../i18n";
import { listen } from "../../lib/bridge";
import { selectedDaemonTransport } from "../../lib/daemonRuntime";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import {
  SecureInputRequestCard,
  type SecureInputRequestView,
} from "./SecureInputRequestCard";
import {
  PLAIN_CHAT_CODE_HINT,
  primaryPendingSecureInputForTab,
  secureInputComposerPlaceholder,
  selectTabSecureInputRequests,
  shouldShowPlainChatCodeHint,
} from "./secureInputUiModel";

const CHANGED_EVENT = "secure-input-requests-changed";
const MESH_CHANGED_EVENT = "mesh-state-changed";

export interface SecureInputContextValue {
  requests: readonly SecureInputRequestView[];
  dismissedIds: ReadonlySet<string>;
  submit: (
    requestId: string,
    value: string,
    expectedInstallationId: string,
    allowAgentAccess?: boolean,
  ) => Promise<SecureInputRequestView>;
  refuse: (requestId: string) => Promise<void>;
  refreshBrowserAction: (requestId: string) => Promise<SecureInputRequestView | null>;
  authorizeProviderLoginStart?: (
    requestId: string,
    expectedInstallationId: string,
    methodId: string,
  ) => Promise<SecureInputRequestView | null>;
  /** Opens a new empty field for a request whose delivery failed. */
  retry: (requestId: string) => Promise<void>;
  dismiss: (requestId: string) => void;
  setTabDocked: (tabId: string, docked: boolean) => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

const DEFAULT_CONTEXT: SecureInputContextValue = {
  requests: [],
  dismissedIds: EMPTY_SET,
  submit: async () => {
    throw new Error("SecureInputProvider is not mounted");
  },
  refuse: async () => {},
  refreshBrowserAction: async () => null,
  authorizeProviderLoginStart: async () => null,
  retry: async () => {},
  dismiss: () => {},
  setTabDocked: () => {},
};

export const SecureInputContext =
  createContext<SecureInputContextValue>(DEFAULT_CONTEXT);

/** Docking changes on every tab switch; only the floating host reads it, so composers never re-render for it. */
export const SecureInputDockedTabsContext = createContext<ReadonlySet<string>>(EMPTY_SET);

export function useSecureInputContext(): SecureInputContextValue {
  return useContext(SecureInputContext);
}

export function useSecureInputDockedTabIds(): ReadonlySet<string> {
  return useContext(SecureInputDockedTabsContext);
}

export function SecureInputProvider({ children }: { children: ReactNode }) {
  const [requests, setRequests] = useState<SecureInputRequestView[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [dockedTabIds, setDockedTabIds] = useState<Set<string>>(() => new Set());

  const refresh = useCallback(async () => {
    try {
      const data = await selectedDaemonTransport.localJson<{
        requests?: SecureInputRequestView[];
      }>("GET", "/api/secure-input/requests");
      if (Array.isArray(data?.requests)) {
        setRequests(data.requests);
      }
    } catch {
      // Daemon not yet ready or caller is non-owner; stay silent until ready.
    }
  }, []);

  useEffect(() => {
    let active = true;
    void refresh();
    let unlisten: (() => void) | null = null;
    let unlistenMesh: (() => void) | null = null;
    // The event carries no metadata (P1-6); always fetch through the owner-only REST route.
    void listen<Record<string, never>>(CHANGED_EVENT, () => {
      if (active) void refresh();
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    // Reconcile immediately when mesh peer access or reachability changes so stale actions clear.
    void listen<Record<string, unknown>>(MESH_CHANGED_EVENT, () => {
      if (active) void refresh();
    }).then((fn) => {
      if (active) unlistenMesh = fn;
      else fn();
    });
    const onReconnect = () => {
      if (active) void refresh();
    };
    window.addEventListener(EVENT_STREAM_READY, onReconnect);
    return () => {
      active = false;
      unlisten?.();
      unlistenMesh?.();
      window.removeEventListener(EVENT_STREAM_READY, onReconnect);
    };
  }, [refresh]);

  const submit = useCallback(
    async (
      requestId: string,
      value: string,
      expectedInstallationId: string,
      allowAgentAccess?: boolean,
    ) => {
      const updated =
        await selectedDaemonTransport.localJson<SecureInputRequestView>(
          "POST",
          `/api/secure-input/requests/${encodeURIComponent(requestId)}/submit`,
          allowAgentAccess === undefined
            ? { value, expectedInstallationId }
            : { value, expectedInstallationId, allowAgentAccess },
        );
      setRequests((prev) =>
        prev.map((item) => (item.requestId === requestId ? updated : item)),
      );
      return updated;
    },
    [],
  );

  const refuse = useCallback(async (requestId: string) => {
    const updated =
      await selectedDaemonTransport.localJson<SecureInputRequestView>(
        "POST",
        `/api/secure-input/requests/${encodeURIComponent(requestId)}/cancel`,
        { reason: "Refused by owner" },
      );
    setRequests((prev) =>
      prev.map((item) => (item.requestId === requestId ? updated : item)),
    );
  }, []);

  const refreshBrowserAction = useCallback(async (requestId: string) => {
    const updated =
      await selectedDaemonTransport.localJson<SecureInputRequestView>(
        "POST",
        `/api/secure-input/requests/${encodeURIComponent(requestId)}/browser-action/refresh`,
        {},
      );
    setRequests((prev) =>
      prev.map((item) => (item.requestId === requestId ? updated : item)),
    );
    return updated;
  }, []);

  const authorizeProviderLoginStart = useCallback(
    async (requestId: string, expectedInstallationId: string, methodId: string) => {
      const updated =
        await selectedDaemonTransport.localJson<SecureInputRequestView>(
          "POST",
          `/api/secure-input/requests/${encodeURIComponent(requestId)}/provider-login/start`,
          { expectedInstallationId, methodId },
        );
      setRequests((prev) =>
        prev.map((item) => (item.requestId === requestId ? updated : item)),
      );
      return updated;
    },
    [],
  );

  const retry = useCallback(async (requestId: string) => {
    const created =
      await selectedDaemonTransport.localJson<SecureInputRequestView>(
        "POST",
        `/api/secure-input/requests/${encodeURIComponent(requestId)}/retry`,
        {},
      );
    setRequests((prev) => {
      const next = prev.map((item) =>
        item.requestId === requestId ? { ...item, retriedAs: created.requestId } : item,
      );
      // The change event may have refreshed the list before this response arrived.
      return next.some((item) => item.requestId === created.requestId) ? next : [created, ...next];
    });
  }, []);

  const dismiss = useCallback((requestId: string) => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(requestId);
      return next;
    });
  }, []);

  const setTabDocked = useCallback((tabId: string, docked: boolean) => {
    setDockedTabIds((prev) => {
      const has = prev.has(tabId);
      if (docked === has) return prev;
      const next = new Set(prev);
      if (docked) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
  }, []);

  const value = useMemo<SecureInputContextValue>(
    () => ({
      requests,
      dismissedIds,
      submit,
      refuse,
      refreshBrowserAction,
      authorizeProviderLoginStart,
      retry,
      dismiss,
      setTabDocked,
    }),
    [
      requests,
      dismissedIds,
      submit,
      refuse,
      refreshBrowserAction,
      authorizeProviderLoginStart,
      retry,
      dismiss,
      setTabDocked,
    ],
  );

  return (
    <SecureInputContext.Provider value={value}>
      <SecureInputDockedTabsContext.Provider value={dockedTabIds}>
        {children}
      </SecureInputDockedTabsContext.Provider>
    </SecureInputContext.Provider>
  );
}

export function useTabSecureInput(
  tabId: string,
  isActive: boolean,
  returnFocusToComposer?: () => void,
) {
  const ctx = useSecureInputContext();
  const [plainChatHintRequestId, setPlainChatHintRequestId] = useState<string | null>(
    null,
  );

  const tabRequests = useMemo(
    () => selectTabSecureInputRequests(ctx.requests, tabId, ctx.dismissedIds),
    [ctx.requests, tabId, ctx.dismissedIds],
  );
  const primaryPending = useMemo(
    () => primaryPendingSecureInputForTab(ctx.requests, tabId),
    [ctx.requests, tabId],
  );
  const composerPlaceholder = secureInputComposerPlaceholder(primaryPending);
  const showPlainChatCodeHint =
    shouldShowPlainChatCodeHint(primaryPending) &&
    plainChatHintRequestId === primaryPending?.requestId;

  const setTabDockedRef = useRef(ctx.setTabDocked);
  setTabDockedRef.current = ctx.setTabDocked;

  useEffect(() => {
    setTabDockedRef.current(tabId, isActive);
    return () => setTabDockedRef.current(tabId, false);
  }, [tabId, isActive]);

  useEffect(() => {
    if (
      plainChatHintRequestId &&
      plainChatHintRequestId !== primaryPending?.requestId
    ) {
      setPlainChatHintRequestId(null);
    }
  }, [plainChatHintRequestId, primaryPending?.requestId]);

  const notePlainChatSubmitted = useCallback(() => {
    if (shouldShowPlainChatCodeHint(primaryPending) && primaryPending) {
      setPlainChatHintRequestId(primaryPending.requestId);
    }
  }, [primaryPending]);

  const dock =
    tabRequests.length > 0 ? (
      <div
        data-testid="tab-secure-input-dock"
        className="mb-2.5 flex flex-col gap-2"
      >
        {showPlainChatCodeHint && (
          <p
            role="note"
            data-testid="secure-input-plain-chat-hint"
            className="ct-card ct-card--quiet flex w-fit max-w-full items-center gap-2 px-3 py-1.5 text-xs"
            style={{ color: "var(--ct-muted-fg)" }}
          >
            <Lock size={13} aria-hidden="true" className="shrink-0" />
            <span>{t(PLAIN_CHAT_CODE_HINT)}</span>
          </p>
        )}
        {tabRequests.map((req) => (
          <SecureInputRequestCard
            key={req.requestId}
            request={req}
            onSubmit={ctx.submit}
            onRefuse={ctx.refuse}
            onRefreshBrowserAction={ctx.refreshBrowserAction}
            onAuthorizeProviderLoginStart={ctx.authorizeProviderLoginStart}
            onRetry={ctx.retry}
            onDismiss={ctx.dismiss}
            onReturnFocus={returnFocusToComposer}
          />
        ))}
      </div>
    ) : null;

  return {
    composerPlaceholder,
    dock,
    notePlainChatSubmitted,
  };
}
