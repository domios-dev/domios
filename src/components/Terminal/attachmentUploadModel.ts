import { TransportError } from "../../lib/transportClient";
import { OutcomeUnknown, RetryableMuxError } from "../../lib/streamMux";
import { MAX_TEMP_FILE_DECODED_BYTES } from "../../../generated/config/attachmentLimits";
import { t } from "../../i18n";

export interface UploadFailure {
  message: string;
  retryable: boolean;
  status?: number;
}

export function classifyUploadFailure(error: unknown): UploadFailure {
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw;
  const muxTransient = error instanceof OutcomeUnknown || error instanceof RetryableMuxError;
  if (error instanceof TransportError) {
    try {
      const body: unknown = JSON.parse(error.body);
      const envelope = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
      const detail = typeof envelope.error === "object" && envelope.error !== null ? envelope.error as Record<string, unknown> : {};
      message = typeof detail.message === "string" ? detail.message
        : typeof envelope.error === "string" ? envelope.error
        : typeof envelope.message === "string" ? envelope.message : t("The attachment could not be uploaded.");
    } catch { message = t("The attachment could not be uploaded."); }
  }
  const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
  const interrupted = muxTransient || error instanceof TypeError
    || (error instanceof Error && ["AbortError", "NotReadableError", "TimeoutError"].includes(error.name));
  if (muxTransient || error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) {
    message = t("The connection was interrupted while uploading. Try again.");
  } else if (error instanceof Error && error.name === "NotReadableError") {
    message = t("The browser could not read this file. Try attaching it again.");
  }
  const multipart = status === 400 && /multipart\/form-data/i.test(raw);
  return { message, status: typeof status === "number" ? status : undefined, retryable: interrupted || multipart || status === 408 || status === 429 || (typeof status === "number" && status >= 500) };
}

export interface AttachmentUpload {
  id: number;
  name: string;
  blob: Blob;
  state: "uploading" | "failed";
  failure?: UploadFailure;
}

export function canRetryUpload(upload: AttachmentUpload): boolean {
  return upload.state === "failed" && upload.failure?.retryable === true;
}

export type UploadCardPresence = "hover" | "announce";

export function uploadCardPresence(hovered: boolean): UploadCardPresence {
  return hovered ? "hover" : "announce";
}

/** A minute plus the time the file needs on a 64 KB/s uplink. */
export function uploadTimeLimitMs(bytes: number): number {
  return 60_000 + Math.ceil(bytes / 64);
}

// A promised file (iOS) or a stalled request may never settle; the capsule must still end.
function bounded<T>(task: Promise<T>, limitMs: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", aborted); };
    const aborted = () => { cleanup(); reject(signal.reason); };
    const timer = setTimeout(() => {
      cleanup(); reject(Object.assign(new Error(t("Upload timed out")), { name: "TimeoutError" }));
    }, limitMs);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    task.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

export function createAttachmentUploads(dependencies: {
  store: (blob: Blob, name: string) => Promise<string>;
  attach: (paths: string[], upload: AttachmentUpload) => unknown;
  begin?: (upload: AttachmentUpload) => void;
  publish: (uploads: AttachmentUpload[]) => void;
}) {
  let sequence = 0;
  let uploads: AttachmentUpload[] = [];
  let active = true;
  const tasks = new Map<number, Promise<string | null | undefined>>();
  const detached = new Set<number>();
  const controllers = new Map<number, AbortController>();
  const publish = () => { if (active) dependencies.publish(uploads.filter(item => !detached.has(item.id))); };
  async function run(upload: AttachmentUpload, attach = true) {
    const controller = new AbortController(); controllers.set(upload.id, controller);
    try {
      if (upload.blob.size > MAX_TEMP_FILE_DECODED_BYTES) throw Object.assign(new Error(t("Attachment exceeds the upload size limit")), { status: 413 });
      const path = await bounded(dependencies.store(upload.blob, upload.name), uploadTimeLimitMs(upload.blob.size), controller.signal);
      if ((!active && !detached.has(upload.id)) || !uploads.some((item) => item.id === upload.id)) return;
      if (!path.trim()) throw new Error(t("Upload returned no attachment path"));
      if (attach && !detached.has(upload.id)) await dependencies.attach([path], upload);
      uploads = uploads.filter((item) => item.id !== upload.id);
      publish();
      return path;
    } catch (error) {
      uploads = uploads.map((item) => item.id === upload.id ? { ...item, state: "failed", failure: classifyUploadFailure(error) } : item);
    } finally {
      if (controllers.get(upload.id) === controller) controllers.delete(upload.id);
    }
    publish();
    return null;
  }
  return {
    async add(blob: Blob, name: string, attach = true) {
      const upload: AttachmentUpload = { id: ++sequence, name, blob, state: "uploading" };
      uploads = [...uploads, upload];
      dependencies.begin?.(upload);
      publish();
      const task = run(upload, attach);
      tasks.set(upload.id, task);
      void task.then(() => tasks.delete(upload.id));
      return task;
    },
    async retry(id: number) {
      const upload = uploads.find((item) => item.id === id);
      if (!upload || !canRetryUpload(upload)) return;
      const pending: AttachmentUpload = { ...upload, state: "uploading", failure: undefined };
      uploads = uploads.map((item) => item.id === id ? pending : item);
      publish();
      const task = run(pending);
      tasks.set(id, task);
      void task.then(() => tasks.delete(id));
      await task;
    },
    take(ids: number[]) {
      const captured = uploads.filter(item => ids.includes(item.id));
      for (const item of captured) detached.add(item.id);
      publish();
      return captured.map(upload => ({
        upload,
        result: (upload.state === "failed" ? Promise.resolve(null) : tasks.get(upload.id) ?? Promise.resolve(null))
          .then(path => {
            Object.assign(upload, uploads.find(item => item.id === upload.id));
            uploads = uploads.filter(item => item.id !== upload.id);
            tasks.delete(upload.id);
            detached.delete(upload.id);
            return path;
          }),
      }));
    },
    remove(id: number) { uploads = uploads.filter((item) => item.id !== id); publish(); },
    dispose() {
      active = false;
      for (const [id, controller] of controllers) if (!detached.has(id)) controller.abort();
      uploads = uploads.filter(item => detached.has(item.id));
    },
  };
}
