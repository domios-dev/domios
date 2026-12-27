import type { LocalArtifactKind } from "@codeterm/chat-core";
export type { LocalArtifactKind } from "@codeterm/chat-core";

export type LocalPreviewFile = import("../../../gen/LocalPreviewFile").LocalPreviewFile;
export type LocalArtifactReadKind = LocalArtifactKind | "image-original" | "pdf-info";

/** `canvas` names the `<ds-canvas src>` file that lists `path` as an item; `signal` cancels supported reads. */
export type LocalArtifactLoader = (
  path: string,
  kind: LocalArtifactReadKind,
  tabId?: string,
  canvas?: string,
  signal?: AbortSignal,
) => Promise<LocalPreviewFile>;

let loader: LocalArtifactLoader | null = null;

export function configureLocalArtifactLoader(next: LocalArtifactLoader | null): void {
  loader = next;
}

export async function loadLocalArtifact(
  path: string,
  kind: LocalArtifactReadKind,
  tabId?: string,
  canvas?: string,
  signal?: AbortSignal,
): Promise<LocalPreviewFile> {
  if (!loader) throw new Error("Local artifact previews are unavailable");
  if (signal) return loader(path, kind, tabId, canvas, signal);
  return canvas === undefined ? loader(path, kind, tabId) : loader(path, kind, tabId, canvas);
}

let opener: ((path: string) => Promise<unknown>) | null = null;
let canOpenOpener: ((tabId?: string) => boolean) | null = null;
export function configureLocalArtifactOpener(
  next: typeof opener,
  canOpen?: ((tabId?: string) => boolean) | null,
) {
  opener = next;
  canOpenOpener = next ? (canOpen ?? null) : null;
}
export async function openLocalArtifact(path: string) {
  if (!opener) throw new Error("Opening local files is unavailable");
  await opener(path);
}

export function localArtifactOpeningAvailable(tabId?: string): boolean {
  return opener !== null && (canOpenOpener ? canOpenOpener(tabId) : true);
}
