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
import { msg, t } from "../i18n";

const PREVIEW_UNAVAILABLE = msg("This file cannot be previewed. It may be missing or access is restricted.");
const MACHINE_OFFLINE = msg("The machine that has this file is offline.");
const MACHINE_ASLEEP = msg("The machine that has this file is asleep or offline.");
const MACHINE_SIGNED_OUT = msg("The machine that has this file is signed out.");
const MACHINE_TOO_OLD = msg("The machine that has this file needs an update to preview it.");

const ASLEEP_CODES = new Set(["machine_sleeping", "credits_exhausted", "machine_stopped"]);
const OFFLINE_CODES = new Set([
  "peer_unroutable",
  "peer_unreachable",
  "peer_name_no_online_record",
  "mesh_transport_nothing_sent",
  "peer_local_api_unreachable",
  "relay_delivery_deadline_exceeded",
]);

const PREVIEW_TIMED_OUT = msg("This preview took too long to load. Try again.");
const REFUSAL_MESSAGES: Record<string, string> = {
  preview_missing: msg("This file does not exist. It may have been moved or deleted."),
  preview_empty: msg("This file is empty."),
  preview_unshared: msg("No message here grants this file. Messages from other agents grant pictures only."),
  preview_bad_path: msg("Only files on a local disk can be previewed; network and device paths are not allowed."),
  preview_private: msg("This file is private, so chats do not show it."),
  preview_linked: msg("This path goes through a link, so chats do not show it."),
  preview_unsupported: msg("This file cannot be previewed. Its format is not supported or it is damaged."),
  preview_unreadable: msg("This file could not be opened. Another program may be using it. Try again."),
  preview_indexing: msg("This chat is still being read. Try again in a moment."),
  preview_index_failed: msg("This chat could not be checked for this file. Try again."),
  preview_index_full: msg("This chat names too many files to check this one. Files in the agent's own folders still open."),
  preview_busy: msg("Too many previews are loading. Try again in a moment."),
};

function refusalMessage(error: unknown): string | null {
  const refusal = previewRefusal(error);
  if (!refusal) return null;
  if (refusal.code !== "preview_too_large") {
    const known = REFUSAL_MESSAGES[refusal.code];
    return known ? t(known) : null;
  }
  const [, amount, unit] = refusal.detail.match(/exceeds (\d+) (bytes|pixels)/) ?? [];
  if (!amount) return t("This file is too large to preview.");
  const limit = unit === "pixels"
    ? t("{count} megapixels", { count: Math.round(Number(amount) / 1_000_000) })
    : Number(amount) >= 1024 * 1024
      ? t("{count} MB", { count: Math.round(Number(amount) / (1024 * 1024)) })
      : t("{count} KB", { count: Math.round(Number(amount) / 1000) });
  return t("This file is too large to preview. The limit is {limit}.", { limit });
}

function previewFailureInfo(
  error: unknown,
  tabId?: string,
  hasRelayTarget = relayTarget() !== null,
): { message: string; machineState: boolean } {
  const reason = refusalMessage(error);
  if (reason) return { message: reason, machineState: false };
  const isRemote = hasRelayTarget || classifyTabTarget(tabId).kind === "remote";
  if (!isRemote) {
    const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    return { message: /TimeoutError|timed out/i.test(raw) ? t(PREVIEW_TIMED_OUT) : t(PREVIEW_UNAVAILABLE), machineState: false };
  }
  const failure = remoteChatFailure(error);
  if (failure.status === 402 || (failure.code !== undefined && ASLEEP_CODES.has(failure.code))
    || /machine.*sleep|asleep|credits_exhausted/i.test(failure.raw)) {
    return { message: t(MACHINE_ASLEEP), machineState: true };
  }
  if (failure.code !== undefined && OFFLINE_CODES.has(failure.code)) {
    return { message: t(MACHINE_OFFLINE), machineState: true };
  }
  const state = remoteChatState(undefined, failure);
  if (state === "offline" || state === "unreachable") return { message: t(MACHINE_OFFLINE), machineState: true };
  if (state === "signed-out") return { message: t(MACHINE_SIGNED_OUT), machineState: true };
  if (state === "too-old") return { message: t(MACHINE_TOO_OLD), machineState: true };
  return { message: t(PREVIEW_UNAVAILABLE), machineState: false };
}

export function previewFailureMessage(
  error: unknown,
  tabId?: string,
  hasRelayTarget = relayTarget() !== null,
): string {
  return previewFailureInfo(error, tabId, hasRelayTarget).message;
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
    const info = previewFailureInfo(error, tabId);
    const previewError = new Error(info.message) as Error & { machineState?: boolean };
    if (info.machineState) previewError.machineState = true;
    throw previewError;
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
