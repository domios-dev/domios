import { X } from "lucide-react";
import { BusyState } from "../shared/BusyState";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import {
  describePluginRefreshError,
  describePluginUpdateBatchFailure,
  formatUpdateProgressText,
  formatUpdatesAvailableText,
  formatUpdatesCompletedText,
  pluginUpdateOutcomeRows,
  type PluginUpdateCheckState,
} from "./pluginUpdatesModel";
import { t } from "../../i18n";

export function PluginUpdateStatusBar({
  state,
  updatableCount,
  onCheckForUpdates,
  onUpdateAll,
  onDismiss,
}: {
  state: PluginUpdateCheckState;
  updatableCount: number;
  onCheckForUpdates: () => void;
  onUpdateAll: () => void;
  onDismiss: () => void;
}) {
  if (state.phase === "idle") return null;

  if (state.phase === "checking") {
    return (
      <div className="store-update-bar" data-testid="extensions-update-status">
        <BusyState inline label={t("Checking for plugin updates…")} />
      </div>
    );
  }

  if (state.phase === "check_error") {
    return (
      <div data-testid="extensions-error">
        <InlineErrorNotice
          description={describePluginRefreshError(state.error)}
          role="alert"
          actions={[
            { label: t("Try again"), onClick: onCheckForUpdates },
            { label: t("Dismiss"), onClick: onDismiss },
          ]}
        />
      </div>
    );
  }

  if (state.phase === "updating") {
    return (
      <div className="store-update-bar" data-testid="extensions-update-status">
        <BusyState
          inline
          label={formatUpdateProgressText(state.current.displayName, state.completed, state.total)}
        />
      </div>
    );
  }

  if (state.phase === "updated" && state.failures.length > 0) {
    const outcomeRows = pluginUpdateOutcomeRows(state.failures);
    return (
      <div data-testid="extensions-update-status">
        <InlineErrorNotice
          description={describePluginUpdateBatchFailure(state.total, state.succeeded, state.failures)}
          role="alert"
          actions={[
            ...(updatableCount > 0 ? [{ label: t("Retry failed"), onClick: onUpdateAll }] : []),
            { label: t("Dismiss"), onClick: onDismiss },
          ]}
        >
          <ul className="store-update-failures" aria-label="Failed plugin updates">
            {outcomeRows.map((row) => (
              <li key={row.id}>
                <strong>{row.name}</strong>: {row.summary}
              </li>
            ))}
          </ul>
        </InlineErrorNotice>
      </div>
    );
  }

  const statusText =
    state.phase === "updated"
      ? formatUpdatesCompletedText(state.succeeded, updatableCount)
      : formatUpdatesAvailableText(updatableCount);

  return (
    <div className="store-update-bar" data-testid="extensions-update-status">
      <span role="status" aria-live="polite" className="store-update-bar-text">
        {statusText}
      </span>
      <div className="store-update-bar-actions">
        {updatableCount > 0 && (
          <button type="button" className="store-btn-pri store-update-all-btn" onClick={onUpdateAll}>
            Update all
          </button>
        )}
        <button
          type="button"
          className="store-btn-ghost store-update-dismiss-btn"
          aria-label="Dismiss"
          onClick={onDismiss}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
