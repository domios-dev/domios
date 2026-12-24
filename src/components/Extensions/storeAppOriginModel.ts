import type { StoreAppItem } from "./storeModel";
import { t } from "../../i18n";

export type StoreAppOrigin = "bundled" | "local";

export interface StoreAppOriginSection {
  origin: StoreAppOrigin;
  title: string;
  items: StoreAppItem[];
}

type OriginFields = Pick<StoreAppItem, "core" | "source" | "bundledByPlugin">;

/** Bundled apps ship with Domios or a plugin; everything else was made or imported here. */
export function storeAppOrigin(item: OriginFields): StoreAppOrigin {
  const shipped =
    item.core ||
    Boolean(item.bundledByPlugin) ||
    item.source.kind === "core" ||
    item.source.kind === "builtin" ||
    item.source.kind === "surface";
  return shipped ? "bundled" : "local";
}

type ForkFields = Pick<StoreAppItem, "slug" | "savedApp" | "activeInstance">;

/** Fork provenance is retained for saved and running apps. */
export function isBundledFork(item: ForkFields): boolean {
  return Boolean(item.savedApp?.forked_from ?? item.activeInstance?.forked_from);
}

export function forkUpstreamUpdated(item: ForkFields): boolean {
  return isBundledFork(item) && (item.savedApp?.forked_from ?? item.activeInstance?.forked_from)?.upstream_updated === true;
}

/** Mirrors the server: core and plugin-bundled apps fork; built-in and surface apps do not. */
export function canForkStoreApp(item: OriginFields & ForkFields): boolean {
  if (!item.slug || !item.savedApp || isBundledFork(item)) return false;
  if (item.source.kind === "builtin" || item.source.kind === "surface") return false;
  return item.core || item.source.kind === "core" || Boolean(item.bundledByPlugin);
}

/** Mirrors the server's refusal: only local apps that no Team bundle owns can be deleted. A fork is unforked instead. */
export function canDeleteStoreApp(
  item: OriginFields & Pick<StoreAppItem, "bundledByTeam"> & Partial<ForkFields>,
): boolean {
  const fork = isBundledFork({ slug: item.slug ?? null, savedApp: item.savedApp ?? null, activeInstance: item.activeInstance ?? null });
  return storeAppOrigin(item) === "local" && !item.bundledByTeam && !fork;
}

export function groupStoreAppsByOrigin(items: readonly StoreAppItem[]): StoreAppOriginSection[] {
  const sections: StoreAppOriginSection[] = [
    { origin: "bundled", title: t("Bundled"), items: [] },
    { origin: "local", title: t("Local"), items: [] },
  ];
  for (const item of items) {
    sections[storeAppOrigin(item) === "bundled" ? 0 : 1].items.push(item);
  }
  return sections.filter((section) => section.items.length > 0);
}
