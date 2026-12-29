import { createNoticePublisher } from "../../lib/notices";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { UI_TRAY_BTN } from "../shared/design";
import { CircleAlert, Download, SquareTerminal, X } from "lucide-react";
import { MotionSpinner } from "@codeterm/chat-ui/MotionSpinner";
import { useUpdatePanel } from "../../hooks/useUpdatePanel";
import { useUpdate, type UpdatePhase } from "../../hooks/useUpdate";
import { useMultiplexer } from "../../store/multiplexer/context";
import { describeError } from "../../lib/describeError";
import { providerUpdateOffers, providerUpdateNoticeSnapshot, subscribeProviderUpdateNotice } from "../../lib/providerUpdateNoticeStore";
import { UpdatePanel } from "../UpdatePanel";
import { UpdatePanelRow, UpdateRowAction } from "../UpdatePanelRow";
import { updateIndicator } from "../../lib/updateStatusModel";
import { t } from "../../i18n";

function knownDownloadPercent(completed: number, total: number | null): number | null {
  if (total === null || !Number.isFinite(total) || total <= 0
    || !Number.isFinite(completed) || completed < 0 || completed > total) return null;
  return Math.round(completed / total * 100);
}

function appPhaseDescription(phase: UpdatePhase): string | null {
  switch (phase) {
    case "checking": return t("Checking for app updates.");
    case "downloading": return t("Downloading app update.");
    case "applying": return t("Applying app update.");
    default: return null;
  }
}

function DownloadProgress({ value }: { value: number }) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  return <span role="progressbar" aria-label="App download progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
    <svg aria-hidden="true" viewBox="0 0 16 16" width={16} height={16}>
      <circle cx={8} cy={8} r={radius} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth={2} />
      <circle cx={8} cy={8} r={radius} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"
        strokeDasharray={circumference} strokeDashoffset={circumference * (1 - value / 100)} transform="rotate(-90 8 8)" />
    </svg>
  </span>;
}

export function UpdateTray() {
  const update = useUpdatePanel();
  useSyncExternalStore(subscribeProviderUpdateNotice, providerUpdateNoticeSnapshot);
  const providerOffers = providerUpdateOffers();
  const app = useUpdate();
  const { upsertToast } = useMultiplexer();
  const [open, setOpen] = useState(false);
  const toastedError = useRef<string | null>(null);
  const toastedFrontend = useRef<string | null>(null);
  const nativeFailure = app.phase === "error" ? app.error : null;
  useEffect(() => {
    if (nativeFailure) setOpen(true);
  }, [nativeFailure]);
  useEffect(() => {
    const release = update.frontendRelease;
    if (!release || toastedFrontend.current === release.releaseId) return;
    toastedFrontend.current = release.releaseId;
    createNoticePublisher({ upsertToast })({ kind: "toast", id: "frontend-update-completed",
      title: t("Interface {version} updated", { version: release.version }), detail: release.notes ? t("What’s new: {notes}", { notes: release.notes }) : t("No restart required."),
      severity: "Info", tabId: null, workspaceId: null });
  }, [update.frontendRelease, upsertToast]);
  useEffect(() => {
    if (!update.error) { toastedError.current = null; return; }
    // An app install that failed has its own message; a second one would only repeat it.
    if (update.installFailure || toastedError.current === update.error) return;
    toastedError.current = update.error;
    const description = describeError(update.error, { operation: "updating components" });
    createNoticePublisher({ upsertToast })({ kind: "toast", id: "component-update-failure",
      title: description.title,
      detail: description.cause,
      severity: "Warning",
      tabId: null,
      workspaceId: null,
      actions: [
        ...(description.raw ? [{ label: t("Copy details"), run: async () => {
              try {
                await navigator.clipboard.writeText(description.raw);
              }
              catch {
                return;
              }
            } }] : []),
        { label: t("Retry"), run: () => update.retry() },
      ] });
  }, [update.error, update.installFailure, update.retry, upsertToast]);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const indicator = updateIndicator(update.rows, { busy: update.busy, checking: update.checking,
    failed: Boolean(update.error), appStaged: update.appStaged });
  const { active, state: activityState } = indicator;
  const offers = indicator.offers || providerOffers.length > 0;
  const visible = indicator.visible || providerOffers.length > 0;
  useEffect(() => {
    if (!visible) setOpen(false);
    else if (open) panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [open, visible]);
  if (!visible) return null;

  const failed = activityState === "failed";
  const appPhase = app.installing ? appPhaseDescription(app.phase) : null;
  const downloadPercent = !failed && app.installing && app.phase === "downloading"
    ? knownDownloadPercent(app.downloadedBytes, app.downloadTotalBytes) : null;
  const activityDescription = !failed && !update.checking && appPhase
    ? `${appPhase}${downloadPercent === null ? "" : ` ${downloadPercent}% downloaded.`}` : providerOffers.length ? providerOffers.map(offer => offer.model.message).join(" ") : indicator.description;
  // Inline, because the tray button's own muted text class would win over a second text class.
  const triggerColor = failed ? "var(--ct-red)" : offers || active || open ? "var(--ct-accent)" : undefined;
  return <>
    <button ref={trigger} type="button" data-testid="settings-update-action" aria-label="Update" aria-description={activityDescription}
      aria-haspopup="dialog" aria-expanded={open} aria-busy={active} data-activity-state={activityState}
      disabled={app.blocking} onClick={() => setOpen(!open)} title={offers ? t("Updates available") : t("Update history")}
      className={UI_TRAY_BTN} style={{ color: triggerColor }}>
      {downloadPercent !== null ? <DownloadProgress value={downloadPercent} />
        : failed ? <CircleAlert size={15} aria-hidden="true" />
          : active ? <MotionSpinner size={15} />
            : <Download size={14} aria-hidden="true" />}
    </button>
    <AnchoredPopover open={open} anchor={trigger} placement="bottom-end" onClose={app.blocking ? undefined : close}>
      <div id="update-tray-dialog" ref={panel} role="dialog" aria-label="Updates" className="w-[400px] max-w-[calc(100vw-24px)] max-h-[min(640px,80vh)] overflow-y-auto">
        <UpdatePanel hiddenProviderOffers={providerOffers.filter(offer => !offer.peerId).map(offer => offer.providerId)}
          providerOfferRows={providerOffers.length > 0 && providerOffers.map(offer => <UpdatePanelRow key={offer.key} name={offer.name} currentVersion={offer.currentVersion}
            targetVersion={offer.targetVersion} icon={<SquareTerminal size={14} aria-hidden="true" />} detail={<>
              {offer.peerId && <span className="block">{offer.peerId}</span>}
              {offer.model.state !== "available" && <span role={offer.model.state === "failed" ? "alert" : "status"} aria-live="polite">{offer.model.message}</span>}
            </>}>
            {offer.model.canUpdate && <UpdateRowAction name={offer.name} onClick={offer.update} />}
            <button type="button" aria-label="Dismiss provider update" title="Dismiss provider update" onClick={offer.dismiss}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"><X size={12} aria-hidden="true" /></button>
          </UpdatePanelRow>)} />
      </div>
    </AnchoredPopover>
  </>;
}
