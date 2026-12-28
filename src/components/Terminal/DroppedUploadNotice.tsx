import { useSyncExternalStore } from "react";
import type { ChatCardMenuItem } from "@codeterm/chat-ui";
import { formatAttachmentMarker, attachmentKindForUpload } from "@codeterm/chat-core";
import { canRetryUpload, classifyUploadFailure, type AttachmentUpload } from "./attachmentUploadModel";
import { addChatSend, setChatSendDraft, setDroppedUploads, failChatSendRequest, updateChatSendContent } from "./chatSendStore";
import { holdChatSendAdmission, sendTrackedChatMessage } from "./chatSendStatus";
import { validatedStore } from "./composerUploadModel";
import { storeBlob } from "./voice/audio";
import { uid } from "../../lib/uid";
import { EMPTY_CAPSULES } from "./composerCapsules";
import { attachmentHostTarget, composeAttachmentDraft } from "./meshAttachmentHandoff";
import { composerAttachmentHandoff } from "./composerAttachmentHandoff";
import { t } from "../../i18n";

const captures = new Map<string, AttachmentUpload[]>();
const key = (tabId: string, id: string) => JSON.stringify([tabId, id]);
export function recordDroppedUploads(tabId: string, id: string, uploads: AttachmentUpload[]) {
  if (!uploads.length) return;
  captures.set(key(tabId, id), uploads.filter(canRetryUpload));
  while (captures.size > 64) captures.delete(captures.keys().next().value!);
  setDroppedUploads(tabId, id, uploads.map(upload => upload.failure ? `${upload.name}: ${upload.failure.message}` : upload.name));
}

const running = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
function publish(captureKey: string) {
  for (const listener of listeners.get(captureKey) ?? []) listener();
}

async function retryDroppedUploads(tabId: string, id: string) {
  const captureKey = key(tabId, id);
  const uploads = captures.get(captureKey);
  if (running.has(captureKey) || !uploads?.length) return;
  running.add(captureKey);
  publish(captureKey);
  try {
    const remaining: AttachmentUpload[] = [];
    for (const upload of uploads) {
      let path: string;
      try { path = await validatedStore(storeBlob, upload.blob, upload.name); }
      catch (error) {
        const failed: AttachmentUpload = { ...upload, state: "failed", failure: classifyUploadFailure(error) };
        remaining.push(failed); continue;
      }
      const sendId = uid();
      const isRemoteTarget = attachmentHostTarget(tabId, composerAttachmentHandoff.relayPeerId()).kind !== "local";
      const content = isRemoteTarget
        ? upload.name
        : formatAttachmentMarker(path, attachmentKindForUpload({ name: upload.name, mime: upload.blob.type }));
      addChatSend(tabId, { id: sendId, correlationId: sendId, content, sentAtMs: Date.now() });
      const releaseAdmission = holdChatSendAdmission(tabId, sendId);
      if (isRemoteTarget) {
        setChatSendDraft(tabId, sendId, {
          text: "", attachments: [path], recordedVoiceAttachments: [], capsules: EMPTY_CAPSULES, reply: null,
        });
      }
      try {
        const prepared = await composeAttachmentDraft(tabId, "", [path], [], composerAttachmentHandoff);
        updateChatSendContent(tabId, sendId, prepared.composed);
        setChatSendDraft(tabId, sendId, undefined);
        await sendTrackedChatMessage(tabId, sendId, prepared.composed).catch(() => {});
      } catch (error) { failChatSendRequest(tabId, sendId, error); }
      finally { releaseAdmission(); }
    }
    if (remaining.some(canRetryUpload)) captures.set(key(tabId, id), remaining.filter(canRetryUpload));
    else captures.delete(key(tabId, id));
    setDroppedUploads(tabId, id, remaining.map(upload => upload.failure ? `${upload.name}: ${upload.failure.message}` : upload.name));
  } finally {
    running.delete(captureKey);
    publish(captureKey);
  }
}

export function useDroppedUploadRecovery(tabId: string, id: string, names?: readonly string[]): ChatCardMenuItem | undefined {
  const captureKey = key(tabId, id);
  const busy = useSyncExternalStore(listener => {
    if (!id || !names?.length) return () => {};
    let owned = listeners.get(captureKey);
    if (!owned) { owned = new Set(); listeners.set(captureKey, owned); }
    const subscribers = owned;
    subscribers.add(listener);
    return () => { subscribers.delete(listener); if (!subscribers.size) listeners.delete(captureKey); };
  }, () => running.has(captureKey));
  return names?.length && captures.get(captureKey)?.length ? {
    label: t("Retry omitted attachments"), ariaLabel: t("Retry omitted attachments"), disabled: busy,
    onSelect: () => { void retryDroppedUploads(tabId, id); },
  } : undefined;
}

export function DroppedUploadNotice({ tabId, id, names }: { tabId: string; id: string; names?: string[] }) {
  const action = useDroppedUploadRecovery(tabId, id, names);
  if (!names?.length) return null;
  return <span role="note" className="inline-flex min-w-0 flex-wrap items-center gap-1 text-xs text-[var(--ct-muted-fg)]">
    <span>{t("{names} was not attached.", { names: names.join(", ") })}</span>
    {action && <button type="button" disabled={action.disabled} onClick={action.onSelect} aria-label={action.ariaLabel} className="shrink-0 whitespace-nowrap">{t("Retry")}</button>}
  </span>;
}
