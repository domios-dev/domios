import { useMemo } from "react";
import { useSecureInputContext, useSecureInputDockedTabIds } from "./SecureInputContext";
import { SecureInputRequestCard } from "./SecureInputRequestCard";
import { selectGlobalFloatingSecureInputRequests } from "./secureInputUiModel";

export function SecureInputRequestHost() {
  const {
    requests,
    dismissedIds,
    submit,
    refuse,
    refreshBrowserAction,
    authorizeProviderLoginStart,
    retry,
    dismiss,
  } =useSecureInputContext();
  const dockedTabIds = useSecureInputDockedTabIds();

  const visible = useMemo(
    () =>
      selectGlobalFloatingSecureInputRequests(
        requests,
        dockedTabIds,
        dismissedIds,
      ),
    [requests, dockedTabIds, dismissedIds],
  );

  if (visible.length === 0) return null;

  return (
    <aside
      aria-label="Pending secure input requests"
      data-testid="secure-input-floating-host"
      className="fixed top-12 right-4 z-50 flex w-[min(28rem,calc(100vw-16px))] flex-col gap-2.5 max-sm:top-[calc(44px+var(--ct-safe-top,0px)+8px)] max-sm:left-2 max-sm:right-2 max-sm:w-auto"
    >
      {visible.map((req) => (
        <SecureInputRequestCard
          key={req.requestId}
          request={req}
          onSubmit={submit}
          onRefuse={refuse}
          onRefreshBrowserAction={refreshBrowserAction}
          onAuthorizeProviderLoginStart={authorizeProviderLoginStart}
          onRetry={retry}
          onDismiss={dismiss}
        />
      ))}
    </aside>
  );
}
