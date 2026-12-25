// i18n-ignore-file: dev-only local preview configuration
import { nativeBridge } from "./nativeBridge";
import { isDsCanvasFilePath, type LocalArtifactKind } from "@codeterm/chat-core";
import { configureHtmlFileLoader, configureImageEditor, configureLocalArtifactLoader, configureLocalArtifactOpener, configureMarkdownLocalFileOpener, configureMediaLeaseLoader, configureMediaSizeProbe, type LocalPreviewFile, type ProbedMedia } from "@codeterm/chat-ui";
import { configureMediaInspector } from "../../packages/chat-ui/src/blocks/mediaInspector";
import { planSidePanelStore } from "../components/Canvas/planSidePanelStore";
import type { ChatDocument } from "../components/Terminal/chatDocuments";
import { openImageEditor } from "../components/Terminal/imageEditorStore";
import { invoke, recoverPreview } from "./bridge";
import { recordClientHealth } from "./clientJournal";
import { previewRefusal } from "./previewRecovery";
import { remoteChatFailure, remoteChatState } from "./remoteChatState";
import { classifyTabTarget } from "./remoteTabTransport";
import { leaseMedia, relayTarget } from "./webApi";

const PREVIEW_UNAVAILABLE = "This file cannot be previewed. It may be missing or access is restricted.";
const MACHINE_OFFLINE = "The machine that has this file is offline.";
const MACHINE_ASLEEP = "The machine that has this file is asleep or offline.";
const MACHINE_SIGNED_OUT = "The machine that has this file is signed out.";
const MACHINE_TOO_OLD = "The machine that has this file needs an update to preview it.";

const ASLEEP_CODES = new Set(["machine_sleeping", "credits_exhausted", "machine_stopped"]);
const OFFLINE_CODES = new Set([
  "peer_unroutable",
  "peer_unreachable",
  "peer_name_no_online_record",
  "mesh_transport_nothing_sent",
  "peer_local_api_unreachable",
  "relay_delivery_deadline_exceeded",
]);

const PREVIEW_TIMED_OUT = "This preview took too long to load. Try again.";
const REFUSAL_MESSAGES: Record<string, string> = {
  preview_missing: "This file does not exist. It may have been moved or deleted.",
  preview_empty: "This file is empty.",
  preview_unshared: "No message here grants this file. Messages from other agents grant pictures only.",
  preview_bad_path: "This is not a plain path on this machine's disk, so chats do not show it.",
  preview_private: "This file is private, so chats do not show it.",
  preview_linked: "This path goes through a link, so chats do not show it.",
  preview_unsupported: "This file cannot be previewed. Its format is not supported or it is damaged.",
  preview_unreadable: "This file could not be opened. Another program may be using it. Try again.",
  preview_indexing: "This chat is still being read. Try again in a moment.",
  preview_index_failed: "This chat could not be checked for this file. Try again.",
  preview_index_full: "This chat names too many files to check this one. Files in the agent's own folders still open.",
  preview_busy: "Too many previews are loading. Try again in a moment.",
};

function refusalMessage(error: unknown): string | null {
  const refusal = previewRefusal(error);
  if (!refusal) return null;
  if (refusal.code !== "preview_too_large") return REFUSAL_MESSAGES[refusal.code] ?? null;
  const [, amount, unit] = refusal.detail.match(/exceeds (\d+) (bytes|pixels)/) ?? [];
  if (!amount) return "This file is too large to preview.";
  const limit = unit === "pixels"
    ? `${Math.round(Number(amount) / 1_000_000)} megapixels`
    : Number(amount) >= 1024 * 1024
      ? `${Math.round(Number(amount) / (1024 * 1024))} MB`
      : `${Math.round(Number(amount) / 1000)} KB`;
  return `This file is too large to preview. The limit is ${limit}.`;
}

export function previewFailureMessage(
  error: unknown,
  tabId?: string,
  hasRelayTarget = relayTarget() !== null,
): string {
  const reason = refusalMessage(error);
  if (reason) return reason;
  const isRemote = hasRelayTarget || classifyTabTarget(tabId).kind === "remote";
  if (!isRemote) {
    const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    return /TimeoutError|timed out/i.test(raw) ? PREVIEW_TIMED_OUT : PREVIEW_UNAVAILABLE;
  }
  const failure = remoteChatFailure(error);
  if (failure.status === 402 || (failure.code !== undefined && ASLEEP_CODES.has(failure.code))
    || /machine.*sleep|asleep|credits_exhausted/i.test(failure.raw)) {
    return MACHINE_ASLEEP;
  }
  if (failure.code !== undefined && OFFLINE_CODES.has(failure.code)) {
    return MACHINE_OFFLINE;
  }
  const state = remoteChatState(undefined, failure);
  if (state === "offline" || state === "unreachable") return MACHINE_OFFLINE;
  if (state === "signed-out") return MACHINE_SIGNED_OUT;
  if (state === "too-old") return MACHINE_TOO_OLD;
  return PREVIEW_UNAVAILABLE;
}

let watchingImages = false;

async function measuredPreview<T>(tabId: string | undefined, load: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const started = performance.now();
  try {
    const value = await load();
    const elapsedMs = Math.round(performance.now() - started);
    if (elapsedMs >= 2_000) recordClientHealth({ event: "preview-slow", elapsedMs });
    return value;
  } catch (error) {
    if (signal?.aborted) throw error;
    recordClientHealth({ event: "preview-failed", elapsedMs: Math.round(performance.now() - started) });
    throw new Error(previewFailureMessage(error, tabId));
  }
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const AUDIO_EXT = /\.(?:mp3|wav|ogg|oga|m4a|weba|flac)$/i;
const VIDEO_EXT = /\.(?:mp4|m4v|webm|mov)$/i;
const PAGE_EXT = /\.html?$/i;

function artifactKindForFilePath(path: string): LocalArtifactKind {
  if (isDsCanvasFilePath(path)) return "canvas";
  if (PAGE_EXT.test(path)) return "page";
  if (IMAGE_EXT.test(path)) return "image";
  if (AUDIO_EXT.test(path)) return "audio";
  if (VIDEO_EXT.test(path)) return "video";
  if (/\.glb$/i.test(path)) return "model3d";
  return "document";
}

function directChatDocumentForPath(path: string): ChatDocument {
  const normalized = path.replace(/\\/g, "/");
  return {
    path,
    kind: artifactKindForFilePath(path),
    name: normalized.split("/").pop() || path,
    shownAt: null,
  };
}

export function configureLocalPreviews(): void {
  if (!watchingImages && typeof document !== "undefined") {
    watchingImages = true;
    document.addEventListener("error", event => {
      if (event.target instanceof HTMLImageElement) recordClientHealth({ event: "preview-failed", elapsedMs: 0 });
    }, true);
  }
  configureHtmlFileLoader((path, tabId, canvas, signal) => measuredPreview(tabId, () => invoke<string>("read_html_preview_file", { path, tabId, ...(canvas ? { canvas } : {}) }, signal), signal));
  configureLocalArtifactLoader((path, kind, tabId, canvas, signal) => measuredPreview(tabId, () => invoke<LocalPreviewFile>("read_local_preview_file", { path, kind, tabId, ...(canvas ? { canvas } : {}) }, signal), signal));
  // Older peers answer the check without `media`; their pictures keep the 16:9 box.
  configureMediaSizeProbe(async (tabId, paths) => (await invoke<{ media?: ProbedMedia[] }>("check_local_preview_files", { paths, tabId, sizesOnly: true })).media ?? []);
  configureMediaLeaseLoader((tabId, path, signal) => measuredPreview(tabId, () => {
    const load = () => leaseMedia(tabId, path, signal);
    return tabId ? recoverPreview(tabId, load, signal) : load();
  }, signal));
  configureMediaInspector((target) => {
    planSidePanelStore.open({
      planId: "",
      documentsTabId: target.tabId ?? "",
      tabView: "inspector",
      mediaInspector: target,
    });
  });
  const canOpenOnThisMachine = (tabId?: string) =>
    Boolean(nativeBridge.window) && relayTarget() === null && classifyTabTarget(tabId).kind === "local";
  configureLocalArtifactOpener(
    nativeBridge.window ? (path) => nativeBridge.revealFile(path) : null,
    canOpenOnThisMachine,
  );
  configureMarkdownLocalFileOpener((path, tabId) => {
    if (canOpenOnThisMachine(tabId)) return false;
    planSidePanelStore.open({
      planId: "",
      documentsTabId: tabId ?? "",
      tabView: "documents",
      directDocument: directChatDocumentForPath(path),
    });
    return true;
  });
  configureImageEditor((target) => openImageEditor(target));
}
