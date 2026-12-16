import { insertIntoComposer } from "./composerInsertion";

export interface ImageEditorRequest {
  id: number;
  path?: string;
  src?: string;
  label: string;
  tabId?: string;
  onMarked?: (markedPath: string) => void;
}

export type OpenImageEditorInput = Omit<ImageEditorRequest, "id">;

let activeRequest: ImageEditorRequest | null = null;
let nextRequestId = 0;
const listeners = new Set<() => void>();
const recentlyMarkedPaths = new Set<string>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function recordMarkedPath(path: string): void {
  if (!path) return;
  recentlyMarkedPaths.add(path);
  if (recentlyMarkedPaths.size > 24) {
    const oldest = recentlyMarkedPaths.values().next().value;
    if (oldest !== undefined) recentlyMarkedPaths.delete(oldest);
  }
}

export function consumeRecentlyMarkedPath(path: string): boolean {
  if (!recentlyMarkedPaths.has(path)) return false;
  recentlyMarkedPaths.delete(path);
  return true;
}

export function openImageEditor(request: OpenImageEditorInput): void {
  if (!request.path && !request.src) return;
  nextRequestId += 1;
  activeRequest = {
    ...request,
    id: nextRequestId,
    onMarked: request.onMarked ?? (request.tabId
      ? (markedPath: string) => {
        recordMarkedPath(markedPath);
        insertIntoComposer(request.tabId!, { kind: "image", path: markedPath });
      }
      : undefined),
  };
  emit();
}

export function closeImageEditor(): void {
  if (!activeRequest) return;
  activeRequest = null;
  emit();
}

export function getImageEditorRequest(): ImageEditorRequest | null {
  return activeRequest;
}

export function subscribeImageEditor(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
