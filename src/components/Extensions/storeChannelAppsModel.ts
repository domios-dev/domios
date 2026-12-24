import type { AppChannelCatalogStatus, AvailableChannelApp } from "../../lib/workspaceAppsTypes";
import type { AppsFilter } from "./storeModel";
import { t } from "../../i18n";

export interface ChannelCatalogNotice {
  state: "offline" | "stale" | "missing";
  message: string;
}

export function shouldShowOfficialChannelSection(filter: AppsFilter): boolean {
  return filter === "all" || filter === "general";
}

export function filterAvailableChannelApps(
  apps: readonly AvailableChannelApp[] | undefined,
  filter: AppsFilter,
  query: string,
): AvailableChannelApp[] {
  if (!apps || apps.length === 0 || !shouldShowOfficialChannelSection(filter)) {
    return [];
  }
  const q = query.trim().toLowerCase();
  const matched = q
    ? apps.filter((app) =>
        [
          app.title,
          app.slug,
          app.description,
          app.plugin_id,
          app.channel,
          ...(app.when ?? []),
          ...(app.opens ?? []),
          "not installed",
          "official",
        ]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
    : [...apps];
  return matched.sort((a, b) => a.title.localeCompare(b.title));
}

export function channelAppRequiresConsentReview(
  app: Pick<AvailableChannelApp, "has_backend" | "sensitive_permissions">,
): boolean {
  return app.has_backend === true || (app.sensitive_permissions?.length ?? 0) > 0;
}

export function resolveChannelCatalogNotice(
  status: AppChannelCatalogStatus | null | undefined,
  refreshNotice: string | null | undefined,
  hasCachedApps: boolean,
): ChannelCatalogNotice | null {
  const explicit = refreshNotice?.trim();
  if (explicit) {
    return { state: "offline", message: explicit };
  }
  if (!status || status.state === "ready") {
    return null;
  }
  if (status.message?.trim()) {
    return { state: status.state, message: status.message.trim() };
  }
  if (status.state === "offline") {
    return {
      state: "offline",
      message: hasCachedApps
        ? t("Offline — showing cached official apps.")
        : t("Offline — official app catalog is not cached yet. Refresh channels when online."),
    };
  }
  if (status.state === "stale") {
    return {
      state: "stale",
      message: t("Showing cached official apps. Refresh channels for the latest catalog."),
    };
  }
  return {
    state: "missing",
    message: t("Official app catalog is not cached yet. Refresh channels to discover official apps."),
  };
}
