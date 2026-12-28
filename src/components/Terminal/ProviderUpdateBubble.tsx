import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Download, X } from "lucide-react";
import { useProviderCliStatus } from "../../hooks/useProviderCliStatus";
import { resolveProviderCliTarget } from "../../lib/providerCliTarget";
import { launchProviderUpdate } from "../../lib/providerUpdate";
import { providerUpdateModel, type ProviderUpdateModel } from "../../lib/providerUpdateModel";
import {
  publishProviderUpdateOffer,
  removeProviderUpdateOffer,
  claimProviderUpdateNotice,
  dismissProviderUpdateNotice,
  isProviderUpdateNoticeDismissed,
  providerUpdateNoticeOwner,
  providerUpdateNoticeSnapshot,
  releaseProviderUpdateNotice,
  subscribeProviderUpdateNotice,
} from "../../lib/providerUpdateNoticeStore";
import { Button } from "../shared/Button";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { t } from "../../i18n";
import { ChatStatusContent } from "./ChatStatusScope";

export function ProviderUpdateNotice({ model, onUpdate, onDismiss }: {
  model: ProviderUpdateModel; onUpdate: () => void; onDismiss: () => void;
}) {
  if (!model.message.trim()) return null;
  return <div role="group" aria-label="Provider CLI update" className="ct-ctx-bubble ct-provider-update">
    <Download size={13} aria-hidden="true" className="shrink-0" />
    <span role="status" className="ct-provider-update__message" aria-live="polite">{model.message}</span>
    {model.canUpdate && <Button size="compact" variant="ghost" onClick={onUpdate}>Update</Button>}
    <button type="button" aria-label="Dismiss provider update" onClick={onDismiss} className="shrink-0 rounded p-1 text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"><X size={12} aria-hidden /></button>
  </div>;
}

export function ProviderUpdateBubble({
  providerId,
  callerTabId,
  peerId,
  turnInProgress = false,
  singleInstance = false,
  active = true,
  offerInHeader = false,
}: {
  providerId: string;
  callerTabId?: string;
  peerId?: string | null;
  turnInProgress?: boolean;
  singleInstance?: boolean;
  active?: boolean;
  offerInHeader?: boolean;
}) {
  const instanceId = useId();
  const target = resolveProviderCliTarget({ callerTabId, peerId });
  const targetKey = `${target.peerId ?? "local"}:${providerId}`;
  const { status, refresh } = useProviderCliStatus(providerId, target.peerId);
  useSyncExternalStore(subscribeProviderUpdateNotice, providerUpdateNoticeSnapshot);
  const [launching, setLaunching] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const activeTarget = useRef(targetKey);
  activeTarget.current = targetKey;
  useEffect(() => {
    setLaunching(false);
    setFailure(null);
  }, [targetKey]);
  const model = providerUpdateModel(status?.display_name ?? providerId, status);
  // A clean finished update needs nothing from the owner, so the chat never announces it.
  const eligible = Boolean(model) && (!turnInProgress || launching || failure !== null || model?.state === "running" || model?.state === "failed" || model?.warning) && !(model?.state === "succeeded" && !model.warning);
  const noticeKey = model ? `${targetKey}:${model.key}` : null;
  const ownerId = callerTabId ?? instanceId;
  const isDismissed = noticeKey ? isProviderUpdateNoticeDismissed(noticeKey) : false;
  const currentOwner = noticeKey ? providerUpdateNoticeOwner(noticeKey) : undefined;
  useEffect(() => {
    if (singleInstance && active && eligible && noticeKey && !isDismissed && currentOwner === undefined) {
      claimProviderUpdateNotice(noticeKey, ownerId);
    }
  }, [singleInstance, active, eligible, noticeKey, ownerId, isDismissed, currentOwner]);
  useEffect(() => {
    if (!singleInstance || !noticeKey) return;
    return () => releaseProviderUpdateNotice(noticeKey, ownerId);
  }, [singleInstance, noticeKey, ownerId]);
  const update = async () => {
    if (launching) return;
    const launchedFor = targetKey;
    setLaunching(true); setFailure(null);
    try {
      await (target.peerId !== undefined
        ? launchProviderUpdate(providerId, target.callerTabId, target.peerId)
        : launchProviderUpdate(providerId, target.callerTabId));
      if (activeTarget.current === launchedFor) await refresh();
    } catch (reason) {
      if (activeTarget.current === launchedFor) {
        setFailure(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (activeTarget.current === launchedFor) setLaunching(false);
    }
  };
  const updateRef = useRef(update);
  updateRef.current = update;
  const shown = launching && model ? { ...model, state: "running" as const, message: t("Starting CLI update…"), canUpdate: false }
    : failure && model ? { ...model, state: "failed" as const, message: failure } : model;
  const showHere = eligible && !isDismissed && (!singleInstance || currentOwner === ownerId);
  const headerOffer = offerInHeader && showHere && shown?.state === "available";
  const offerMessage = shown?.message;
  const offerModelRef = useRef(model);
  offerModelRef.current = model;
  const offerName = `${status?.display_name ?? providerId} CLI`;
  const currentVersion = status?.detected_version ?? null;
  const targetVersion = status?.latest_version ?? null;
  useEffect(() => {
    const offerModel = offerModelRef.current;
    if (!headerOffer || !offerModel || !noticeKey) return;
    publishProviderUpdateOffer({ key: noticeKey, ownerId, providerId, peerId: target.peerId, model: offerModel,
      name: offerName, currentVersion, targetVersion,
      update: () => void updateRef.current(), dismiss: () => dismissProviderUpdateNotice(noticeKey) });
    return () => removeProviderUpdateOffer(noticeKey, ownerId);
  }, [headerOffer, noticeKey, ownerId, providerId, target.peerId, offerMessage, offerName, currentVersion, targetVersion]);
  if (!showHere || !shown || !noticeKey || headerOffer) return null;
  const dismiss = () => dismissProviderUpdateNotice(noticeKey);
  if (shown.state === "failed") return <RecoveryNotice needsAttention cause={`update:${targetKey}`} severity="grey" testId="provider-update-failed"
    title={t("The CLI update failed")} detail={shown.message}
    primary={shown.canUpdate ? { label: t("Try again"), run: () => void update() } : undefined} onDismiss={dismiss} />;
  return <ChatStatusContent attention={Boolean(shown.warning)}><ProviderUpdateNotice model={shown} onUpdate={() => void update()} onDismiss={dismiss} /></ChatStatusContent>;
}
