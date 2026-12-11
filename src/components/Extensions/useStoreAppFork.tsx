import { useCallback, useState } from "react";
import { GitFork, Undo2 } from "lucide-react";
import { resolveWorkspaceAppsClient } from "../../lib/workspaceAppsClient";
import type { DropdownMenuEntry } from "../shared/DropdownMenu";
import { ConfirmDialog } from "./ConfirmDialog";
import { canForkStoreApp, isBundledFork } from "./storeAppOriginModel";
import type { StoreAppItem } from "./storeModel";

type PendingForkAction = { kind: "fork" | "unfork"; item: StoreAppItem };

/** Owner-only Fork and Unfork for bundled apps; the Store runs as the owner, so the daemon admits both directly. */
export function useStoreAppFork({
  peerId,
  setBusyKey,
  setActionError,
  onChanged,
}: {
  peerId: string | null;
  setBusyKey: (key: string | null) => void;
  setActionError: (message: string | null) => void;
  onChanged: (item: StoreAppItem) => Promise<void>;
}) {
  const [pending, setPending] = useState<PendingForkAction | null>(null);
  const cancelForkAction = useCallback(() => setPending(null), []);
  const requestFork = useCallback((item: StoreAppItem) => setPending({ kind: "fork", item }), []);
  const requestUnfork = useCallback((item: StoreAppItem) => setPending({ kind: "unfork", item }), []);

  const confirm = async ({ kind, item }: PendingForkAction) => {
    const allowed = kind === "fork" ? canForkStoreApp(item) : isBundledFork(item);
    const slug = item.slug;
    if (!allowed || !slug) return;
    const client = resolveWorkspaceAppsClient(peerId);
    setPending(null);
    setBusyKey(`${kind}:${item.id}`);
    setActionError(null);
    try {
      await (kind === "fork" ? client.fork?.(slug) : client.unfork?.(slug));
      await onChanged(item);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const dialog = pending ? (
    pending.kind === "fork" ? (
      <ConfirmDialog
        title={`Fork ${pending.item.title}?`}
        message="Your fork is a local copy that replaces the bundled app everywhere, keeping its data. When the bundled app updates, the fork shows Upstream updated; your agents can merge the changes when you ask. Unfork returns to the bundled app."
        confirmLabel="Fork"
        cancelLabel="Cancel"
        testId="store-app-fork-confirm"
        onConfirm={() => void confirm(pending)}
        onCancel={cancelForkAction}
      />
    ) : (
      <ConfirmDialog
        title={`Unfork ${pending.item.title}?`}
        message="This deletes your fork and its changes and returns to the bundled app. The app's data is kept."
        confirmLabel="Unfork"
        cancelLabel="Cancel"
        destructive
        testId="store-app-unfork-confirm"
        onConfirm={() => void confirm(pending)}
        onCancel={cancelForkAction}
      />
    )
  ) : null;

  const forkMenuItems = (item: StoreAppItem, disabled: boolean): DropdownMenuEntry[] => {
    if (canForkStoreApp(item)) {
      return [{
        label: "Fork…",
        icon: <GitFork size={14} strokeWidth={1.75} aria-hidden="true" />,
        "data-testid": "store-app-fork-item",
        disabled,
        onClick: () => requestFork(item),
      }];
    }
    if (isBundledFork(item)) {
      return [{
        label: "Unfork…",
        icon: <Undo2 size={14} strokeWidth={1.75} aria-hidden="true" />,
        "data-testid": "store-app-unfork-item",
        danger: true,
        disabled,
        onClick: () => requestUnfork(item),
      }];
    }
    return [];
  };

  return { forkMenuItems, requestUnfork, cancelForkAction, dialog };
}
