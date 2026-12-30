import { createHostList, type HostListState, type HostTranscriptRow } from "@codeterm/chat-core";

interface Picture { tabId: string; state: HostListState; owners: number; publication: number }
const pictures = new Map<string, Picture>();
const listeners = new Map<string, Set<() => void>>();
const tabListeners = new Map<string, Set<() => void>>();
const empty = createHostList();
let publication = 0;
const rowSizes = new WeakMap<HostTranscriptRow, number>();
const MAX_IDLE_PICTURES = 8;
const MAX_IDLE_CHARS = 3_000_000;
const array = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const field = (value: unknown, key: string): unknown => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
const stringSize = (value: unknown): number => typeof value === "string" ? value.length : 0;

export function hostChatScope(tabId: string, sessionId: string | null, nonce: string | null | undefined): string {
  return JSON.stringify([tabId, sessionId, nonce ?? null]);
}

function estimateRow(row: HostTranscriptRow): number {
  const cached = rowSizes.get(row);
  if (cached != null) return cached;
  let size = 96 + row.content.length + (row.toolResult?.length ?? 0);
  if (row.toolInput && typeof row.toolInput === "object") {
    for (const value of Object.values(row.toolInput)) if (typeof value === "string") size += value.length;
  }
  for (const edit of array(row.toolEdits)) size += stringSize(field(edit, "old")) + stringSize(field(edit, "new"));
  for (const diff of array(row.fileDiffs)) for (const hunk of array(field(diff, "hunks"))) for (const line of array(field(hunk, "lines"))) size += stringSize(line);
  rowSizes.set(row, size);
  return size;
}

export function estimateHostChatChars(tabId: string): number {
  let size = 0;
  for (const picture of pictures.values()) if (picture.tabId === tabId) for (const row of picture.state.rows) size += estimateRow(row);
  return size;
}

function emit(scope: string): void { for (const listener of listeners.get(scope) ?? []) listener(); }
function emitTab(tabId: string): void { for (const listener of tabListeners.get(tabId) ?? []) listener(); }

function evictIdle(): void {
  const idle: { scope: string; size: number }[] = [];
  let total = 0;
  for (const [scope, picture] of pictures) if (picture.owners === 0) {
    const size = picture.state.rows.reduce((sum, row) => sum + estimateRow(row), 0);
    idle.push({ scope, size }); total += size;
  }
  let count = idle.length;
  for (const picture of idle) {
    if (count <= MAX_IDLE_PICTURES && total <= MAX_IDLE_CHARS) break;
    const tabId = pictures.get(picture.scope)!.tabId;
    pictures.delete(picture.scope); total -= picture.size; count--; emit(picture.scope); emitTab(tabId);
  }
}

export function readHostChatPicture(scope: string): HostListState { return pictures.get(scope)?.state ?? empty; }

export function readLatestHostChatPicture(tabId: string): HostListState {
  let latest: Picture | undefined;
  for (const picture of pictures.values()) if (picture.tabId === tabId && picture.state.epoch != null
    && (!latest || picture.publication > latest.publication)) latest = picture;
  return latest?.state ?? empty;
}

export function retainHostChatPicture(scope: string, tabId: string): () => void {
  const picture = pictures.get(scope) ?? { tabId, state: empty, owners: 0, publication: 0 };
  picture.owners++;
  pictures.delete(scope); pictures.set(scope, picture);
  let released = false;
  return () => {
    if (released) return;
    released = true; picture.owners--;
    if (pictures.get(scope) === picture) { pictures.delete(scope); pictures.set(scope, picture); }
    evictIdle();
  };
}

export function rememberHostChatPicture(scope: string, state: HostListState): void {
  const picture = pictures.get(scope);
  if (!picture || picture.state === state || state.phase === "closed") return;
  picture.state = state;
  picture.publication = ++publication;
  emit(scope); emitTab(picture.tabId);
}

export function subscribeHostChatPicture(scope: string, changed: () => void): () => void {
  const group = listeners.get(scope) ?? new Set(); group.add(changed); listeners.set(scope, group);
  return () => { group.delete(changed); if (!group.size) listeners.delete(scope); };
}

export function subscribeHostChatTabPicture(tabId: string, changed: () => void): () => void {
  const group = tabListeners.get(tabId) ?? new Set(); group.add(changed); tabListeners.set(tabId, group);
  return () => { group.delete(changed); if (!group.size) tabListeners.delete(tabId); };
}

export function clearHostChatPictures(): void {
  for (const [scope, picture] of pictures) if (picture.owners === 0) { pictures.delete(scope); emit(scope); emitTab(picture.tabId); }
}
