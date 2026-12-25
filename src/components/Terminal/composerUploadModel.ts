import { MAX_VIDEO_BYTES, VIDEO_SNIFF_BYTES, attachmentKindForUpload, attachmentKindForPath, validateAttachment } from "@codeterm/chat-core";
import { createAttachmentUploads, type AttachmentUpload } from "./attachmentUploadModel";
import { addCapsule, capsuleSpans, type CapsuleRegistry, type ComposerCapsule } from "./composerCapsules";
import { identifyOpaqueImage, imageUploadName } from "./composerTransferModel";
import { t } from "../../i18n";

export interface ComposerUpload extends AttachmentUpload { label: string }

export function draftHasPendingUploads(text: string, registry: CapsuleRegistry): boolean {
  return capsuleSpans(text).some(({ label }) => registry[label]?.uploadId !== undefined);
}

/** Rejects a video the host would not play before any byte is stored; the chip shows the error. */
export async function validatedStore(store: (blob: Blob, name: string) => Promise<string>, blob: Blob, name: string): Promise<string> {
  const kind = attachmentKindForUpload({ name, mime: blob.type });
  const head = kind === "video" ? new Uint8Array(await blob.slice(0, VIDEO_SNIFF_BYTES).arrayBuffer()) : undefined;
  const verdict = validateAttachment({ kind, size: blob.size, head });
  if (!verdict.ok) {
    throw new Error(
      blob.size > MAX_VIDEO_BYTES
        ? t("Video is {size} MB; the limit is {limit} MB", {
          size: Math.ceil(blob.size / (1024 * 1024)),
          limit: MAX_VIDEO_BYTES / (1024 * 1024),
        })
        : t("Unsupported video format; use MP4, MOV or WebM"),
    );
  }
  const image = isOpaque(blob, name) ? await identifyOpaqueImage(new File([blob], name)) : null;
  return image ? store(image, image.name) : store(blob, imageUploadName(name, blob.type));
}

function isOpaque(blob: Blob, name: string): boolean {
  return (!blob.type || blob.type === "application/octet-stream") && !/\.[a-z0-9]{1,8}$/i.test(name);
}

/** Capsules restored from a draft whose upload died with the page; the bytes are gone, so only removal remains. */
export function interruptedUploads(registry: CapsuleRegistry, live: readonly ComposerUpload[]): ComposerUpload[] {
  return Object.values(registry).flatMap(({ label, uploadId, displayName }) => uploadId === undefined || uploadId >= 0 || live.some(item => item.id === uploadId)
    ? [] : [{ id: uploadId, label, name: displayName ?? label, blob: new Blob(), state: "failed" as const,
      failure: { message: t("Upload was interrupted. Remove it and attach the file again."), retryable: false } }]);
}

export function createComposerUploads(deps: {
  registry: () => CapsuleRegistry;
  commit: (registry: CapsuleRegistry) => void;
  insert: (capsule: ComposerCapsule) => void;
  /** The current draft text, so a capsule removed from it stops holding its number. */
  draft?: () => string | undefined;
  store: (blob: Blob, name: string) => Promise<string>;
  publish: (uploads: ComposerUpload[]) => void;
}) {
  const labels = new Map<number, string>();
  return createAttachmentUploads({
    store: (blob, name) => validatedStore(deps.store, blob, name),
    begin: (upload) => {
      const added = addCapsule(deps.registry(), {
        path: upload.name, kind: attachmentKindForUpload({ name: upload.name, mime: upload.blob.type }),
      }, deps.draft?.());
      const capsule = { ...added.capsule, path: "", uploadId: upload.id, displayName: upload.name };
      labels.set(upload.id, capsule.label);
      deps.commit({ ...added.registry, [capsule.label]: capsule });
      deps.insert(capsule);
    },
    attach: ([path], upload) => {
      const label = labels.get(upload.id);
      if (!label) return;
      const registry = deps.registry();
      const capsule = registry[label];
      if (capsule?.uploadId !== upload.id) return;
      const { uploadId: _uploadId, ...ready } = capsule;
      deps.commit({ ...registry, [label]: { ...ready, path, kind: attachmentKindForPath(path) } });
    },
    publish: (uploads) => deps.publish(uploads.map((upload) => ({ ...upload, label: labels.get(upload.id)! }))),
  });
}
