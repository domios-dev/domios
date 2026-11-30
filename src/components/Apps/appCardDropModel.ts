import { resolveAppScope, sameAppScope, savedAppMatchesScope, type ActiveAppInstance, type AppScope, type SavedWorkspaceApp } from "../../lib/workspaceApps";
import type { SortableGroupData } from "../Sidebar/sidebarReorderModel";

export type AppCardSource = { kind: "running"; app: ActiveAppInstance } | { kind: "saved"; app: SavedWorkspaceApp };
export type AppCardDrop = { kind: "noop" } | { kind: "bind"; appId: string; scope: AppScope }
  | { kind: "launch" | "install-launch"; slug: string; scope: AppScope };

export function resolveAppCardDrop(source: AppCardSource, scope: AppScope): AppCardDrop {
  if (source.kind === "running") {
    return sameAppScope(resolveAppScope(source.app), scope) ? { kind: "noop" } : { kind: "bind", appId: source.app.app_id, scope };
  }
  return { kind: savedAppMatchesScope(source.app, scope) ? "launch" : "install-launch", slug: source.app.slug, scope };
}

export function appCardTarget(id: string, data: SortableGroupData | undefined, source?: AppCardSource): AppScope | undefined {
  if (!data) return;
  const scope: AppScope | undefined = id.startsWith("tab:") && data.canBindApp !== false
    ? { kind: "tab", tab_id: id.slice(4) }
    : data.group === "app-scope-drop" ? data.targetScope
    : data.group === "app-owner-drop" ? { kind: "general" } : undefined;
  if (scope && source?.kind === "running" && sameAppScope(resolveAppScope(source.app), scope)) return;
  return scope;
}

export function appCardDropError(source: AppCardSource, rollbackFailed = false): string {
  const title = source.app.title;
  if (rollbackFailed) return `Couldn’t launch ${title}. It’s still installed here.`;
  return source.kind === "saved" ? `Couldn’t launch ${title} here.` : `Couldn’t move ${title} here.`;
}

export interface AppCardDragData {
  group: "app-card";
  source: AppCardSource;
  onDrop: (scope: AppScope, workspaceId?: string, onSuccess?: () => void) => void;
}

export function isAppCardDrag(data: unknown): data is AppCardDragData {
  return typeof data === "object" && data !== null && "group" in data && data.group === "app-card";
}
