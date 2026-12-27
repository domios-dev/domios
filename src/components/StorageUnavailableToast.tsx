import { createNoticePublisher } from "../lib/notices";
import { useEffect, useRef } from "react";
import { useMultiplexer } from "../store/multiplexer/hooks";
import { t } from "../i18n";

const TOAST_ID = "storage-unavailable";

export function StorageUnavailableToast({ active }: { active: boolean }) {
  const { dismissToast, upsertToast } = useMultiplexer();
  const wasActive = useRef(false);

  useEffect(() => {
    if (!active) {
      if (wasActive.current) dismissToast(TOAST_ID);
      wasActive.current = false;
      return;
    }
    wasActive.current = true;
    createNoticePublisher({ upsertToast })({ kind: "toast", id: TOAST_ID,
      title: t("Storage is unavailable"),
      detail: t("Your data is preserved. See the incident."),
      severity: "Error",
      tabId: null,
      workspaceId: null });
  }, [active, dismissToast, upsertToast]);

  return null;
}
