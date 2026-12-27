import { CheckCircle2, CircleAlert, Clock3, Download, Globe, Puzzle, RotateCw, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import { useUpdatePanel } from "../hooks/useUpdatePanel";
import { useTouchOptimizedUi } from "../hooks/useTouchOptimizedUi";
import { groupUpdates, type UpdateGroup } from "../lib/updatePanelModel";
import { updateRestartDescription } from "../lib/updateStatusModel";
import { SettingsCard } from "./Settings/shared";
import { BrandMark } from "./brand/BrandMark";
import { DotMatrixCanvas } from "./brand/DotMatrixCanvas";
import { useBusyWaves } from "./brand/useBusyWaves";
import { usePrefersReducedMotion } from "./brand/usePrefersReducedMotion";
import { BusySpinner } from "./shared/BusyState";
import { Button } from "./shared/Button";
import { FloatingTooltip } from "./shared/FloatingTooltip";
import { UpdateBlockingTabs } from "./UpdateBlockingTabs";
import { t } from "../i18n";

function RowIcon({ group }: { group: UpdateGroup }) {
  if (group === "App") return <BrandMark size={14} />;
  if (group === "Interface") return <Globe size={14} aria-hidden="true" />;
  if (group === "Plugins") return <Puzzle size={14} aria-hidden="true" />;
  return <SquareTerminal size={14} aria-hidden="true" />;
}

function formatErrorTooltip(message: string | null, recovery: string | null, details: string | null | undefined): string {
  const parts = [message, recovery, details && details !== message ? details : null].filter((value): value is string => Boolean(value?.trim()));
  return parts.join("\n") || t("Update failed");
}

/** The one Updates card: the titlebar popover and Settings both render it; `waves` off where the host page owns the dot stage. */
export function UpdatePanel({ children, waves = true, hiddenProviderOffers = [] }: { children?: ReactNode; waves?: boolean; hiddenProviderOffers?: readonly string[] }) {
  const { busy, error } = useUpdatePanel();
  const reducedMotion = usePrefersReducedMotion();
  const { matrix, emitWave } = useBusyWaves(busy, Boolean(error));
  return <SettingsCard
    backdrop={waves ? <DotMatrixCanvas ref={matrix} mode="loading" reducedMotion={reducedMotion} intensity={0.35} /> : undefined}
    icon={waves && busy ? <span data-dot-origin className="inline-flex"><BrandMark motion="load" onRelease={emitWave} /></span> : <Download size={16} />}
    title={t("Updates")}>
    <UpdatePanelContents hiddenProviderOffers={hiddenProviderOffers}>{children}</UpdatePanelContents>
  </SettingsCard>;
}

function UpdatePanelContents({ children, hiddenProviderOffers }: { children?: ReactNode; hiddenProviderOffers: readonly string[] }) {
  const update = useUpdatePanel();
  const touchMode = useTouchOptimizedUi();
  const rows = update.rows.filter(row => row.state !== "available" || !update.providerRows.some(provider => provider.id === row.id && hiddenProviderOffers.includes(provider.target.provider)));
  const hasUpdatable = update.rows.some(item =>
    !item.channelError
    && item.state !== "completed"
    && item.targetVersion !== null
    && (item.canApply ?? update.items.some(offer => offer.id === item.id)),
  );
  const hasFailedRow = update.rows.some(row => row.state === "failed");
  const panelErrorTooltip = update.error && !hasFailedRow && !update.installFailure
    ? formatErrorTooltip(update.error, update.errorRecovery, update.errorDetails)
    : null;
  return (
      <div className="flex flex-col gap-2.5">
        {update.rows.length > 0 && (
          <div className="min-w-0">
            {groupUpdates(rows).map(section => (
              <section key={section.group} aria-label={t("{group} updates", { group: section.group })} className="min-w-0">
                {section.items.map(item => {
                  const row = update.rows.find(current => current.id === item.id)!;
                  const provider = update.providerRows.find(current => current.id === item.id);
                  const isQuietManualUpdate = Boolean(provider && provider.canApply && item.targetVersion === null && row.state === "last_known");
                  const canApply = !item.channelError && (provider ? provider.canApply : update.items.some(current => current.id === item.id))
                    && (row.state === "available" || isQuietManualUpdate || (row.state === "failed" && !update.error && !update.awaitingRetry));
                  const restart = update.appStaged && row.group === "App" ? updateRestartDescription(row, true) : null;
                  const doneVersion = item.targetVersion ?? item.currentVersion;
                  const versionTitle = item.targetVersion ? `${item.currentVersion} → ${item.targetVersion}` : item.currentVersion;
                  const rowFailureTooltip = row.state === "failed"
                    ? row.failureReason ?? formatErrorTooltip(update.error, update.errorRecovery, update.errorDetails)
                    : null;
                  return <div key={item.id} className="grid h-9 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5">
                    <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-[var(--ct-muted)]">
                      <RowIcon group={item.group} />
                    </span>
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="min-w-0 truncate text-xs font-medium text-[var(--ct-fg)]">{item.name}</span>
                      <span title={versionTitle} className={`shrink-0 text-[11px] tabular-nums ${row.state === "completed" ? "text-[var(--ct-green)]" : "text-[var(--ct-muted)]"}`}>
                        {row.state === "completed"
                          ? doneVersion
                          : <>{item.currentVersion}{item.targetVersion && <> → <span className="text-[var(--ct-muted-fg)]">{item.targetVersion}</span></>}</>}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                      {restart && (
                        <FloatingTooltip content={restart} placement="left-center" touchMode={touchMode}>
                          <span role="status" aria-label={restart} className="inline-flex h-6 w-6 items-center justify-center text-[var(--ct-accent)]">
                            <RotateCw size={13} aria-hidden="true" />
                          </span>
                        </FloatingTooltip>
                      )}
                      {rowFailureTooltip && (
                        <FloatingTooltip content={rowFailureTooltip} placement="left-center" touchMode={touchMode}>
                          <span role="alert" aria-label={t("{name} update failed: {reason}", { name: item.name, reason: rowFailureTooltip })} className="inline-flex h-6 w-6 items-center justify-center text-[var(--ct-red)]">
                            <CircleAlert size={14} aria-hidden="true" />
                          </span>
                        </FloatingTooltip>
                      )}
                      {row.state === "active" && (
                        <span role="status" aria-label={t("{name} update active", { name: item.name })} title={item.group === "App" && update.appProgress !== null ? `${Math.round(update.appProgress)}%` : undefined} className="inline-flex h-6 w-6 items-center justify-center text-[var(--ct-accent)]">
                          <BusySpinner icon={RotateCw} size={14} spinning />
                        </span>
                      )}
                      {row.state === "queued" && (
                        <span role="status" aria-label={t("{name} update queued", { name: item.name })} className="inline-flex h-6 w-6 items-center justify-center text-[var(--ct-muted-fg)]">
                          <Clock3 size={14} aria-hidden="true" />
                        </span>
                      )}
                      {row.state === "completed" && !restart && (
                        <span role="status" aria-label={t("{name} update completed", { name: item.name })} className="inline-flex h-6 w-6 items-center justify-center text-[var(--ct-green)]">
                          <CheckCircle2 size={14} aria-hidden="true" />
                        </span>
                      )}
                      {canApply && (
                        <button
                          type="button"
                          disabled={update.busy || update.checking}
                          aria-label={t("Update {name}", { name: item.name })}
                          title={t("Update {name}", { name: item.name })}
                          onClick={() => void update.applyItem(item.id)}
                          className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)] ${item.targetVersion !== null ? "text-[var(--ct-accent)] hover:bg-[var(--ct-accent)]/15" : "text-[var(--ct-muted-fg)] hover:bg-[var(--ct-bg-hover)] hover:text-[var(--ct-fg)]"}`}
                        >
                          <Download size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>;
                })}
              </section>
            ))}
          </div>
        )}
        {update.installFailure && (
          <div role={update.installFailure.retry ? "alert" : "status"} className="flex flex-col items-start gap-1.5 text-xs">
            <strong className="font-medium text-[var(--ct-fg)]">{update.installFailure.title}</strong>
            <p title={update.errorDetails ?? undefined} className="break-words text-[var(--ct-muted-fg)]">{update.installFailure.reason}</p>
            {update.installFailure.retry && (
              <Button variant="primary" size="compact" disabled={update.busy || update.checking} onClick={() => void update.tryInstallAgain()}>
                Try again
              </Button>
            )}
          </div>
        )}
        <UpdateBlockingTabs tabs={update.blockingTabs} />
        {children}
        <div className="flex items-center justify-between gap-2 border-t border-[var(--ct-border)] pt-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Check again"
              title="Check again"
              disabled={update.checking || (update.busy && !update.error)}
              onClick={() => void update.retry()}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-[var(--ct-bg-hover)] hover:text-[var(--ct-fg)] disabled:pointer-events-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)] ${update.checking ? "text-[var(--ct-accent)]" : "text-[var(--ct-muted-fg)] disabled:opacity-40"}`}
            >
              <BusySpinner icon={RotateCw} size={14} spinning={update.checking} />
            </button>
            {panelErrorTooltip && (
              <FloatingTooltip content={panelErrorTooltip} placement="top-start" touchMode={touchMode}>
                <span role="alert" aria-label={t("Update failed: {reason}", { reason: panelErrorTooltip })} className="inline-flex h-7 w-7 items-center justify-center text-[var(--ct-red)]">
                  <CircleAlert size={15} aria-hidden="true" />
                </span>
              </FloatingTooltip>
            )}
          </div>
          <Button variant={hasUpdatable || update.busy ? "primary" : "ghost"} size="compact" className="gap-1.5" aria-label="Update all" disabled={update.busy || update.checking || update.awaitingRetry || !hasUpdatable} onClick={() => void update.updateAll()}>
            <BusySpinner icon={update.busy ? RotateCw : Download} size={13} spinning={update.busy} />
            <span>Update all</span>
          </Button>
        </div>
      </div>
  );
}
