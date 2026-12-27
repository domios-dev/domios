import { useEffect } from "react";
import { useUpdate } from "../hooks/useUpdate";
import { useMultiplexer } from "../store/multiplexer/hooks";
import { createNoticePublisher } from "../lib/notices";
import { installNotice } from "../lib/installFailure";
import { updateNotice } from "../lib/updateNotice";
import { updatePresentation } from "../lib/updatePresentation";
import { RestoreStatePanel } from "./Terminal/RestoreStatePanel";
import type { RestoreStageView } from "../lib/restoreStageView";
import { updateStageView } from "../lib/updateStageView";
import { t } from "../i18n";

export function UpdateProgressLayer() {
  const { status, latestVersion, error, toastOpen, installing, dismissUpdateToast, applyUpdate } = useUpdate();
  const { upsertToast } = useMultiplexer();
  const { blocking, background, retry, title } = updatePresentation(status, installing, latestVersion);
  useEffect(() => {
    if (!toastOpen || !background) return;
    const failure = retry && error ? installNotice(error) : null;
    const notice = updateNotice({
      title: failure?.title ?? title,
      body: retry ? "No reason was reported." : "You can keep working. View download and preparation progress in Updates.",
      failed: failure?.retry ?? retry,
      error: failure?.reason ?? error,
      latestVersion: failure ? null : latestVersion,
    });
    createNoticePublisher({ upsertToast })({
      kind: "toast", id: "app-update", tabId: null, workspaceId: null,
      title: notice.title, detail: notice.body, severity: notice.severity, persistent: notice.retry,
      actions: notice.retry ? [{ label: t("Try again"), run: () => { void applyUpdate({ retry: true }); } }] : undefined,
    });
    dismissUpdateToast();
  }, [toastOpen, background, retry, title, error, latestVersion, upsertToast, dismissUpdateToast, applyUpdate]);
  if (!blocking) return null;
  const stage = status === "restarting" ? "restarting" : "applying";
  return <UpdateScreen view={updateStageView(stage, latestVersion)} />;
}

export function UpdateScreen({ view, contained = false }: { view: RestoreStageView; contained?: boolean }) {
  return (
    <div data-testid="update-screen" className={`${contained ? "absolute" : "fixed"} inset-0 z-[90] bg-[var(--ct-bg)]`}>
      <RestoreStatePanel view={view} pulse />
    </div>
  );
}
