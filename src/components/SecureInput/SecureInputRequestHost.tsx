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
      className="fixed bottom-4 right-4 z-50 flex w-full max-w-md flex-col gap-2.5 px-2"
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
