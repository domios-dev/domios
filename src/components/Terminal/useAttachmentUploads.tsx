import { signalFrontendUploads } from "../../lib/frontendUpdate/appState";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { canRetryUpload, createAttachmentUploads, type AttachmentUpload } from "./attachmentUploadModel";
import { RecoveryNotice } from "./recovery/RecoveryNotice";
import { storeBlob } from "./voice/audio";
import { t } from "../../i18n";

export function useAttachmentUploads(onAttach: (paths: string[]) => unknown) {
  const attachRef = useRef(onAttach);
  attachRef.current = onAttach;
  const [uploads, setUploads] = useState<AttachmentUpload[]>([]);
  const uploadOwner = useRef({}).current;
  const uploadOwnerId = useId();
  const controllerRef = useRef<ReturnType<typeof createAttachmentUploads> | null>(null);
  const controller = useCallback(() => controllerRef.current ??= createAttachmentUploads({
    store: storeBlob, attach: (paths) => attachRef.current(paths), publish: next => { signalFrontendUploads(uploadOwner, next.filter(item => item.state === "uploading").length); setUploads(next); },
  }), [uploadOwner]);
  useEffect(() => () => { controllerRef.current?.dispose(); controllerRef.current = null; signalFrontendUploads(uploadOwner, 0); }, []);
  // Stable entry points: callers key window listeners and memoized props on them, and render on every streamed chunk.
  const actions = useMemo(() => ({
    add: (blob: Blob, name: string) => controller().add(blob, name),
    store: async (blob: Blob, name: string) => (await controller().add(blob, name, false)) ?? "",
    addFiles: async (files: Iterable<File>) => { await Promise.all(Array.from(files, (file) => controller().add(file, file.name || "file.bin"))); },
  }), [controller]);
  const status = useMemo(() => uploads.filter(upload => upload.state === "failed").map(upload => <RecoveryNotice needsAttention key={upload.id}
      cause={`upload:${uploadOwnerId}:${upload.id}`} severity="grey" testId="attachment-upload-notice" title={t("{name} wasn't attached", { name: upload.name })}
      detail={upload.failure?.message} details={upload.failure?.message}
      primary={canRetryUpload(upload) ? { label: t("Try again"), ariaLabel: t("Retry attachment {name}", { name: upload.name }), run: () => { void controller().retry(upload.id); } } : undefined}
      secondary={{ label: t("Remove"), ariaLabel: t("Remove attachment {name}", { name: upload.name }), run: () => controller().remove(upload.id) }}
      onDismiss={() => controller().remove(upload.id)} />), [uploads, controller, uploadOwnerId]);
  return { ...actions, status, busy: uploads.some((upload) => upload.state === "uploading") };
}
