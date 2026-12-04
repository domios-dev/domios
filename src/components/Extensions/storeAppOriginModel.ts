import type { StoreAppItem } from "./storeModel";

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

/** Mirrors the server's refusal: only local apps that no Team bundle owns can be deleted. */
export function canDeleteStoreApp(item: OriginFields & Pick<StoreAppItem, "bundledByTeam">): boolean {
  return storeAppOrigin(item) === "local" && !item.bundledByTeam;
}

export function groupStoreAppsByOrigin(items: readonly StoreAppItem[]): StoreAppOriginSection[] {
  const sections: StoreAppOriginSection[] = [
    { origin: "bundled", title: "Bundled", items: [] },
    { origin: "local", title: "Local", items: [] },
  ];
  for (const item of items) {
    sections[storeAppOrigin(item) === "bundled" ? 0 : 1].items.push(item);
  }
  return sections.filter((section) => section.items.length > 0);
}
