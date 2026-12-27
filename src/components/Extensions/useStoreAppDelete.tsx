import { useCallback, useState } from "react";
import { WebApiError } from "../../lib/webApi";
import { resolveWorkspaceAppsClient } from "../../lib/workspaceAppsClient";
import { ConfirmDialog } from "./ConfirmDialog";
import { canDeleteStoreApp } from "./storeAppOriginModel";
import type { StoreAppItem } from "./storeModel";
import { t, tp } from "../../i18n";

/** A saved app is one server call (it stops the instances itself); an unsaved one is its instances. */
async function deleteStoreApp(item: StoreAppItem, peerId: string | null): Promise<void> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (item.savedApp && item.slug) {
    await client.deleteSaved(item.slug);
    return;
  }
  const appIds = item.instances.length > 0
    ? item.instances.map((inst) => inst.appId)
    : item.activeInstance ? [item.activeInstance.app_id] : [];
  for (const appId of appIds) {
    try {
      await client.close(appId);
    } catch (err) {
      if (!(err instanceof WebApiError && err.status === 404)) throw err;
    }
  }
}

export function useStoreAppDelete({
  peerId,
  setBusyKey,
  setActionError,
  onDeleted,
}: {
  peerId: string | null;
  setBusyKey: (key: string | null) => void;
  setActionError: (error: unknown) => void;
  onDeleted: (item: StoreAppItem) => Promise<void>;
}) {
  const [pending, setPending] = useState<StoreAppItem | null>(null);
  const cancelDelete = useCallback(() => setPending(null), []);

  const confirmDelete = async (item: StoreAppItem) => {
    if (!canDeleteStoreApp(item)) return;
    setPending(null);
    setBusyKey(`delete:${item.id}`);
    setActionError(null);
    try {
      await deleteStoreApp(item, peerId);
      await onDeleted(item);
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyKey(null);
    }
  };

  const running = pending?.instances.length ?? 0;
  const dialog = pending ? (
    <ConfirmDialog
      title={t("Delete {title}?", { title: pending.title })}
      message={
        running > 0
          ? tp(
              "This permanently deletes the app and all of its saved data. Its running instance will also be stopped.",
              "This permanently deletes the app and all of its saved data. All {count} running instances will also be stopped.",
              running,
              { count: running },
            )
          : t("This permanently deletes the app and all of its saved data.")
      }
      confirmLabel={t("Delete")}
      cancelLabel={t("Cancel")}
      destructive
      testId="store-app-delete-confirm"
      onConfirm={() => void confirmDelete(pending)}
      onCancel={cancelDelete}
    />
  ) : null;

  return { requestDelete: setPending, cancelDelete, dialog };
}
