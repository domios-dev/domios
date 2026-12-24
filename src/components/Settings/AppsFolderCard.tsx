import { useCallback, useEffect, useMemo, useState } from "react";
import { FolderOpen } from "lucide-react";
import { listen } from "../../lib/bridge";
import { nativeBridge } from "../../lib/nativeBridge";
import { BusyState } from "../shared/BusyState";
import { ConfirmDialog } from "../Extensions/ConfirmDialog";
import { createAppsFolderApi, type AppsFolderApi } from "./appsFolderApi";
import {
  APPS_ROOT_CHANGED_EVENT,
  APPS_ROOT_MOVE_PROGRESS_EVENT,
  formatAppsRootMoveResult,
  formatAppsRootProgress,
  parseAppsRootError,
  parseAppsRootProgress,
  type AppsRootMoveProgress,
  type AppsRootStatus,
} from "./appsFolderModel";
import { SettingsCard, SettingsPill, SettingsRow } from "./shared";
import { t } from "../../i18n";

export interface AppsFolderCardProps {
  peerId?: string;
  api?: AppsFolderApi;
  pickFolder?: (defaultPath: string) => Promise<string | null>;
  subscribeProgress?: (handler: (progress: AppsRootMoveProgress) => void) => () => void;
  subscribeChanged?: (handler: () => void) => () => void;
}

export function AppsFolderCard({
  peerId,
  api: injectedApi,
  pickFolder: injectedPickFolder,
  subscribeProgress: injectedSubscribeProgress,
  subscribeChanged: injectedSubscribeChanged,
}: AppsFolderCardProps) {
  const api = useMemo(
    () => injectedApi ?? createAppsFolderApi(peerId),
    [injectedApi, peerId],
  );
  const nativeDialogs = peerId ? undefined : nativeBridge.dialogs;
  const hasPicker = Boolean(injectedPickFolder ?? nativeDialogs);

  const [status, setStatus] = useState<AppsRootStatus | null>(null);
  const [moving, setMoving] = useState(false);
  const [deletingOld, setDeletingOld] = useState(false);
  const [progress, setProgress] = useState<AppsRootMoveProgress | null>(null);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api.getStatus();
      if (next) {
        setStatus(next);
        setMoving(next.move_in_progress);
      }
    } catch {
      // Keep current state when status probe is unavailable.
    }
  }, [api]);

  useEffect(() => {
    setStatus(null);
    setProgress(null);
    setResultMessage(null);
    setError(null);
    setEditingPath(false);
    setConfirmingDelete(null);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (injectedSubscribeProgress) {
      return injectedSubscribeProgress((next) => setProgress(next));
    }
    if (peerId) return;
    let active = true;
    let off: (() => void) | undefined;
    void listen<unknown>(APPS_ROOT_MOVE_PROGRESS_EVENT, (event) => {
      const parsed = parseAppsRootProgress(event?.payload);
      if (parsed) setProgress(parsed);
    })
      .then((unlisten) => {
        if (active) off = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      off?.();
    };
  }, [injectedSubscribeProgress, peerId]);

  useEffect(() => {
    if (injectedSubscribeChanged) {
      return injectedSubscribeChanged(() => {
        void refresh();
      });
    }
    if (peerId) return;
    let active = true;
    let off: (() => void) | undefined;
    void listen<unknown>(APPS_ROOT_CHANGED_EVENT, () => {
      void refresh();
    })
      .then((unlisten) => {
        if (active) off = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      off?.();
    };
  }, [injectedSubscribeChanged, peerId, refresh]);

  const runMove = useCallback(
    async (targetPath: string | null) => {
      setMoving(true);
      setError(null);
      setResultMessage(null);
      setProgress(null);
      try {
        const result = await api.moveRoot(targetPath);
        setEditingPath(false);
        setManualPath("");
        setResultMessage(formatAppsRootMoveResult(result));
        setStatus((prev) => ({
          root: result.root,
          default_root: result.default_root,
          is_default: result.is_default,
          saved_dir: prev?.saved_dir ?? "",
          data_dir: prev?.data_dir ?? "",
          runtime_dir: prev?.runtime_dir ?? "",
          previous_root: result.previous_root ?? null,
          move_in_progress: false,
        }));
        void refresh();
      } catch (cause) {
        setError(parseAppsRootError(cause).message);
      } finally {
        setMoving(false);
        setProgress(null);
      }
    },
    [api, refresh],
  );

  const handleChangeClick = async () => {
    if (!status || moving || deletingOld) return;
    setError(null);
    if (hasPicker) {
      try {
        const chosen = injectedPickFolder
          ? await injectedPickFolder(status.root)
          : await nativeDialogs?.open({
              directory: true,
              multiple: false,
              defaultPath: status.root,
              title: t("Choose Apps folder"),
            });
        const picked = Array.isArray(chosen) ? chosen[0] : chosen;
        if (typeof picked === "string" && picked.trim().length > 0) {
          await runMove(picked.trim());
        }
      } catch (cause) {
        setError(parseAppsRootError(cause).message);
      }
      return;
    }
    setManualPath(status.root);
    setEditingPath(true);
  };

  const handleDeleteOld = async () => {
    setConfirmingDelete(null);
    if (!status?.previous_root || moving || deletingOld) return;
    setDeletingOld(true);
    setError(null);
    try {
      const res = await api.deletePrevious();
      setStatus((prev) => (prev ? { ...prev, previous_root: null } : prev));
      setResultMessage(t("Deleted old apps folder at {path}.", { path: res.deleted_root }));
      void refresh();
    } catch (cause) {
      setError(parseAppsRootError(cause).message);
    } finally {
      setDeletingOld(false);
    }
  };

  if (!status) return null;

  const busy = moving || deletingOld;

  return (
    <SettingsCard
      icon={<FolderOpen size={16} />}
      title={t("Apps folder")}
      description={t("Saved apps, app data and runtime apps on this machine.")}
    >
      <SettingsRow className="flex-wrap gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <code
            data-testid="apps-folder-path"
            title={status.root}
            className="min-w-0 truncate rounded bg-[var(--ct-bg)] px-2 py-1 text-xs text-[var(--ct-fg)]"
          >
            {status.root}
          </code>
          {status.is_default && <SettingsPill tone="muted">Default</SettingsPill>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!status.is_default && (
            <button
              type="button"
              className="ct-bar-pill"
              disabled={busy}
              onClick={() => void runMove(null)}
            >
              Use default
            </button>
          )}
          <button
            type="button"
            className="ct-bar-pill"
            data-testid="apps-folder-change"
            disabled={busy}
            onClick={() => void handleChangeClick()}
          >
            Change…
          </button>
        </div>
      </SettingsRow>

      {editingPath && !hasPicker && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (manualPath.trim()) void runMove(manualPath.trim());
          }}
        >
          <input
            type="text"
            aria-label="New apps folder path"
            className="ct-field min-w-0 flex-1"
            value={manualPath}
            disabled={busy}
            onInput={(event) => setManualPath(event.currentTarget.value)}
            placeholder={status.default_root}
          />
          <button
            type="submit"
            className="ct-bar-pill"
            disabled={busy || !manualPath.trim()}
          >
            Move
          </button>
          <button
            type="button"
            className="ct-bar-pill"
            disabled={busy}
            onClick={() => {
              setEditingPath(false);
              setError(null);
            }}
          >
            Cancel
          </button>
        </form>
      )}

      {moving && (
        <div data-testid="apps-folder-progress" className="text-xs text-[var(--ct-muted-fg)]">
          <BusyState
            inline
            phase="work"
            label={progress ? formatAppsRootProgress(progress) : t("Moving apps folder…")}
          />
        </div>
      )}

      {!moving && resultMessage && (
        <p
          role="status"
          data-testid="apps-folder-result"
          className="m-0 text-xs text-[var(--ct-muted-fg)]"
        >
          {resultMessage}
        </p>
      )}

      {error && (
        <p
          role="alert"
          data-testid="apps-folder-error"
          className="m-0 text-xs text-[var(--ct-red)]"
        >
          {error}
        </p>
      )}

      {status.previous_root && (
        <div
          data-testid="apps-folder-previous"
          className="flex items-center gap-1.5 text-xs text-[var(--ct-muted-fg)]"
        >
          <span className="min-w-0 truncate">
            {t("Old folder kept at {path}", { path: status.previous_root })}
          </span>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmingDelete(status.previous_root ?? null)}
            className="ct-settings-link shrink-0 text-[var(--ct-red)] underline-offset-2 hover:underline disabled:opacity-50"
          >
            {deletingOld ? t("Deleting…") : t("Delete")}
          </button>
        </div>
      )}

      {confirmingDelete && confirmingDelete === status.previous_root && (
        <ConfirmDialog
          title={t("Delete old apps folder?")}
          message={t("{path}\n\nThe saved apps, app data and runtime apps kept in this folder are permanently deleted. The current apps folder is not touched.", { path: confirmingDelete })}
          confirmLabel={t("Delete")}
          destructive
          testId="apps-folder-delete-confirm"
          onCancel={() => setConfirmingDelete(null)}
          onConfirm={() => void handleDeleteOld()}
        />
      )}
    </SettingsCard>
  );
}
