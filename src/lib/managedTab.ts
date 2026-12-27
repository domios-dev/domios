import type { Tab } from "./types";
import { t } from "../i18n";

export function managedTabPresentation(managed: Tab["managed"]): { locked: boolean; label: string | null } {
  if (!managed) return { locked: false, label: null };
  return {
    locked: !managed.manager_closed,
    label: managed.manager_closed
      ? t("Manager {manager_name} closed. You can send messages.", { manager_name: managed.manager_name })
      : t("Managed by {manager_name}", { manager_name: managed.manager_name }),
  };
}
