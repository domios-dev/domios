import { baseDaemonTransport, daemonTransportForPeer } from "./daemonBootstrap";
import { relayTarget, WebApiError, webFetch } from "./webApi";
import type {
  AppScope,
  DomappExportResponse,
  DomappImportPreview,
  DomappImportResponse,
  DomplExportResponse,
  DomplImportPreview,
  DomplImportResponse,
} from "./workspaceAppsTypes";

export const MESH_DOMAPP_MAX_BYTES = 25 * 1024 * 1024;

function normalizePeer(peerId?: string | null): string | null {
  const trimmed = peerId?.trim();
  return trimmed ? trimmed : null;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBlob(encoded: string, mime = "application/octet-stream"): Blob {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function filenameFromDisposition(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const match = /filename="?([^";\r\n]+)"?/i.exec(disposition);
  return match?.[1]?.trim() || fallback;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportDomappForTarget(
  slug: string,
  peerId?: string | null,
): Promise<{ blob: Blob; filename: string }> {
  const targetPeer = normalizePeer(peerId) ?? relayTarget()?.id ?? null;
  const fallback = `${slug}.domapp`;
  if (targetPeer) {
    const res = await daemonTransportForPeer(targetPeer).json<DomappExportResponse>(
      "POST",
      "/api/apps/export",
      { slug, inline_base64: true },
    );
    if (!res.archive_base64) {
      throw new Error("Peer did not return exported .domapp archive data");
    }
    return {
      blob: base64ToBlob(res.archive_base64),
      filename: res.filename || fallback,
    };
  }
  const path = `/api/apps/saved/${encodeURIComponent(slug)}/export`;
  const res = await webFetch(path, { method: "GET" });
  if (!res.ok) {
    throw new WebApiError(res.status, path, await res.text());
  }
  const blob = await res.blob();
  const filename = filenameFromDisposition(res.headers.get("content-disposition"), fallback);
  return { blob, filename };
}

export async function previewDomappImportForTarget(
  file: File | Blob,
  options?: { slug?: string; scope?: AppScope; workspaceId?: string },
  peerId?: string | null,
): Promise<DomappImportPreview> {
  const targetPeer = normalizePeer(peerId) ?? relayTarget()?.id ?? null;
  if (targetPeer) {
    if (file.size > MESH_DOMAPP_MAX_BYTES) {
      throw new Error("Importing onto a remote peer supports .domapp files up to 25 MiB");
    }
    const archive_base64 = await blobToBase64(file);
    return daemonTransportForPeer(targetPeer).json<DomappImportPreview>(
      "POST",
      "/api/apps/import/preview",
      {
        archive_base64,
        ...(options?.slug ? { slug: options.slug } : {}),
        ...(options?.scope ? { scope: options.scope } : {}),
        ...(options?.workspaceId ? { workspace_id: options.workspaceId } : {}),
      },
    );
  }
  const form = new FormData();
  const filename = file instanceof File && file.name ? file.name : "app.domapp";
  form.append("file", file, filename);
  if (options?.slug) form.append("slug", options.slug);
  if (options?.scope) form.append("scope", JSON.stringify(options.scope));
  if (options?.workspaceId) form.append("workspace_id", options.workspaceId);
  return baseDaemonTransport().upload<DomappImportPreview>("/api/apps/import/preview", form);
}

export async function importDomappForTarget(
  file: File | Blob,
  options?: {
    slug?: string;
    scope?: AppScope;
    workspaceId?: string;
    launch?: boolean;
    decisionId?: string;
  },
  peerId?: string | null,
): Promise<DomappImportResponse> {
  const targetPeer = normalizePeer(peerId) ?? relayTarget()?.id ?? null;
  if (targetPeer) {
    if (file.size > MESH_DOMAPP_MAX_BYTES) {
      throw new Error("Importing onto a remote peer supports .domapp files up to 25 MiB");
    }
    const archive_base64 = await blobToBase64(file);
    return daemonTransportForPeer(targetPeer).json<DomappImportResponse>(
      "POST",
      "/api/apps/import",
      {
        archive_base64,
        ...(options?.slug ? { slug: options.slug } : {}),
        ...(options?.scope ? { scope: options.scope } : {}),
        ...(options?.workspaceId ? { workspace_id: options.workspaceId } : {}),
        ...(options?.launch ? { launch: true } : {}),
        ...(options?.decisionId ? { decision_id: options.decisionId } : {}),
      },
    );
  }
  const form = new FormData();
  const filename = file instanceof File && file.name ? file.name : "app.domapp";
  form.append("file", file, filename);
  if (options?.slug) form.append("slug", options.slug);
  if (options?.scope) form.append("scope", JSON.stringify(options.scope));
  if (options?.workspaceId) form.append("workspace_id", options.workspaceId);
  if (options?.launch) form.append("launch", "true");
  if (options?.decisionId) form.append("decision_id", options.decisionId);
  return baseDaemonTransport().upload<DomappImportResponse>("/api/apps/import", form);
}

export async function exportDomplForTarget(
  id: string,
  peerId?: string | null,
): Promise<{ blob: Blob; filename: string }> {
  const targetPeer = normalizePeer(peerId) ?? relayTarget()?.id ?? null;
  const fallback = `${id}.dompl`;
  if (targetPeer) {
    const res = await daemonTransportForPeer(targetPeer).json<DomplExportResponse>(
      "POST",
      "/api/plugins/export",
      { id, inline_base64: true },
    );
    if (!res.archive_base64) {
      throw new Error("Peer did not return exported .dompl archive data");
    }
    return {
      blob: base64ToBlob(res.archive_base64),
      filename: res.filename || fallback,
    };
  }
  const path = `/api/plugins/${encodeURIComponent(id)}/export`;
  const res = await webFetch(path, { method: "GET" });
  if (!res.ok) {
    throw new WebApiError(res.status, path, await res.text());
  }
  const blob = await res.blob();
  const filename = filenameFromDisposition(res.headers.get("content-disposition"), fallback);
  return { blob, filename };
}

export async function previewDomplImportForTarget(
  file: File | Blob,
  peerId?: string | null,
): Promise<DomplImportPreview> {
  const targetPeer = normalizePeer(peerId) ?? relayTarget()?.id ?? null;
  if (targetPeer) {
    if (file.size > MESH_DOMAPP_MAX_BYTES) {
      throw new Error("Importing onto a remote peer supports .dompl files up to 25 MiB");
    }
    const archive_base64 = await blobToBase64(file);
    return daemonTransportForPeer(targetPeer).json<DomplImportPreview>(
      "POST",
      "/api/plugins/import/preview",
      { archive_base64 },
    );
  }
  const form = new FormData();
  const filename = file instanceof File && file.name ? file.name : "plugin.dompl";
  form.append("file", file, filename);
  return baseDaemonTransport().upload<DomplImportPreview>("/api/plugins/import/preview", form);
}

export async function importDomplForTarget(
  file: File | Blob,
  options?: { decisionId?: string },
  peerId?: string | null,
): Promise<DomplImportResponse> {
  const targetPeer = normalizePeer(peerId) ?? relayTarget()?.id ?? null;
  if (targetPeer) {
    if (file.size > MESH_DOMAPP_MAX_BYTES) {
      throw new Error("Importing onto a remote peer supports .dompl files up to 25 MiB");
    }
    const archive_base64 = await blobToBase64(file);
    return daemonTransportForPeer(targetPeer).json<DomplImportResponse>(
      "POST",
      "/api/plugins/import",
      {
        archive_base64,
        ...(options?.decisionId ? { decision_id: options.decisionId } : {}),
      },
    );
  }
  const form = new FormData();
  const filename = file instanceof File && file.name ? file.name : "plugin.dompl";
  form.append("file", file, filename);
  if (options?.decisionId) form.append("decision_id", options.decisionId);
  return baseDaemonTransport().upload<DomplImportResponse>("/api/plugins/import", form);
}
