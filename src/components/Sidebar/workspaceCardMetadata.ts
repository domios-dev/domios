import { loadClientPageSelection, saveClientPageSelection } from "../../lib/clientPageSelection";

const STORAGE_KEY = "codeterm.sidebar.workspace-card-initials";

export type WorkspaceInitials = Record<string, string>;

export function normalizeWorkspaceInitials(value: string): string {
  return Array.from(value.trim().toLocaleUpperCase()).filter((char) => /[\p{L}\p{N}]/u.test(char)).slice(0, 2).join("");
}

export function defaultWorkspaceInitials(name: string): string {
  const words = name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .split(/[\s_-]+/u)
    .map((part) => normalizeWorkspaceInitials(part))
    .filter(Boolean);
  if (words.length > 1) return `${words[0][0]}${words[1][0]}`;
  return normalizeWorkspaceInitials(words[0] ?? name) || "WS";
}

export function workspaceDisplayInitials(workspaces: readonly { id: string; name: string }[], custom: WorkspaceInitials = {}): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set(Object.values(custom));
  const bases = new Set(workspaces.map(workspace => defaultWorkspaceInitials(workspace.name)));
  for (const workspace of [...workspaces].sort((a, b) => a.id.localeCompare(b.id))) {
    if (custom[workspace.id]) {
      result.set(workspace.id, custom[workspace.id]);
      continue;
    }
    const base = defaultWorkspaceInitials(workspace.name);
    let label = base;
    if (used.has(label)) {
      const letters = Array.from(workspace.name.toLocaleUpperCase()).filter(char => /[\p{L}\p{N}]/u.test(char));
      const sameName = workspaces.some(other => other.id !== workspace.id && other.name === workspace.name);
      const candidate = sameName ? undefined : letters.slice(1).map(char => `${base[0]}${char}`).find(value => !used.has(value) && !bases.has(value));
      if (candidate) label = candidate;
      else {
        let suffix = 2;
        while (used.has(`${base[0]}${suffix}`) || bases.has(`${base[0]}${suffix}`)) suffix += 1;
        label = `${base[0]}${suffix}`;
      }
    }
    used.add(label);
    result.set(workspace.id, label);
  }
  return result;
}

export interface WorkspaceInitialsEntry {
  key: string;
  peerId: string | null;
  workspace: { id: string; name: string };
}

export function inventoryWorkspaceInitials(entries: readonly WorkspaceInitialsEntry[], custom: WorkspaceInitials): Map<string, string> {
  const qualifiedCustom = Object.fromEntries(entries.flatMap(entry => {
    const value = custom[entry.key] ?? (entry.peerId === null ? custom[entry.workspace.id] : undefined);
    return value ? [[entry.key, value]] : [];
  }));
  return workspaceDisplayInitials(entries.map(entry => ({ id: entry.key, name: entry.workspace.name })), qualifiedCustom);
}

export function loadWorkspaceInitials(): WorkspaceInitials {
  try {
    const value = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(value).flatMap(([id, initials]) => {
      const normalized = typeof initials === "string" ? normalizeWorkspaceInitials(initials) : "";
      return normalized ? [[id, normalized]] : [];
    }));
  } catch {
    return {};
  }
}

export function persistWorkspaceInitials(initials: WorkspaceInitials): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(initials));
  } catch {}
}

export function loadSelectedWorkspaceId(): string | null {
  return loadClientPageSelection()?.workspaceId ?? null;
}

export function persistSelectedWorkspaceId(workspaceId: string): void {
  const saved = loadClientPageSelection();
  saveClientPageSelection({ workspaceId, tabId: saved?.workspaceId === workspaceId ? saved.tabId : null });
}
