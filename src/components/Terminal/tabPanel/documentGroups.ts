import { isTabularExtension } from "@codeterm/chat-ui";
import type { ChatDocument } from "../chatDocuments";
import { displayPath, pathName } from "./pathTree";
import { t, msg } from "../../../i18n";

export type DocumentGroupId = "project" | "pad" | "attachments";
export type DocumentCategory = "images" | "media" | "tables" | "docs" | "canvas";
export type DocumentFilter = "all" | DocumentCategory;

export interface DocumentGroupItem {
  document: ChatDocument;
  group: DocumentGroupId;
  category: DocumentCategory;
  displayName: string;
  treePath: string;
}

export interface DocumentGroupSection {
  id: DocumentGroupId;
  label: string;
  defaultCollapsed: boolean;
  items: DocumentGroupItem[];
}

export interface DocumentFilterOption {
  id: DocumentFilter;
  label: string;
  count: number;
}

const GROUP_META: ReadonlyArray<{ id: DocumentGroupId; label: string; defaultCollapsed: boolean }> = [
  { id: "project", label: msg("Project"), defaultCollapsed: false },
  { id: "pad", label: msg("Agent Pad"), defaultCollapsed: false },
  { id: "attachments", label: msg("Chat Attachments"), defaultCollapsed: true },
];

const CATEGORY_META: ReadonlyArray<{ id: DocumentCategory; label: string }> = [
  { id: "images", label: msg("Images") },
  { id: "media", label: msg("Media & 3D") },
  { id: "tables", label: msg("Tables") },
  { id: "docs", label: msg("Docs") },
  { id: "canvas", label: msg("Canvas") },
];

const AGENT_PAD_RE = /(?:^|\/)(?:\.(?:domios|codeterm)[^/]*\/runtime\/)?agent-pads\/[^/]+\/(.+)$/i;
const ATTACHMENT_INBOX_RE = /(?:^|\/)agent-pads\/[^/]+\/inbox\/(.+)$/i;
const ATTACHMENT_TEMP_RE = /(?:^|\/)(?:temp|tmp)\/codeterm-chat\/(.+)$/i;
const ATTACHMENT_CHAT_DIR_RE = /(?:^|\/)codeterm-chat\/(.+)$/i;
const ATTACHMENT_UPLOADS_RE = /(?:^|\/)uploads\/(.+)$/i;
const UUID_PREFIX_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[-_](.+)$/i;

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function stripUuidPrefix(name: string): string {
  const match = UUID_PREFIX_RE.exec(name);
  return match && match[1].trim() ? match[1] : name;
}

export function documentCategory(document: Pick<ChatDocument, "kind" | "path">): DocumentCategory {
  if (document.kind === "image" || document.kind === "compare") return "images";
  if (document.kind === "audio" || document.kind === "video" || document.kind === "model3d") return "media";
  if (document.kind === "canvas") return "canvas";
  if (document.kind === "document" && isTabularExtension(document.path)) return "tables";
  return "docs";
}

export function classifyDocumentPath(path: string): { group: DocumentGroupId; relativePath: string | null } {
  const normalized = normalizePath(path);
  const inbox = ATTACHMENT_INBOX_RE.exec(normalized);
  if (inbox) return { group: "attachments", relativePath: inbox[1] };

  const temp = ATTACHMENT_TEMP_RE.exec(normalized)
    ?? ATTACHMENT_CHAT_DIR_RE.exec(normalized)
    ?? ATTACHMENT_UPLOADS_RE.exec(normalized);
  if (temp) return { group: "attachments", relativePath: temp[1] };

  const pad = AGENT_PAD_RE.exec(normalized);
  if (pad) return { group: "pad", relativePath: pad[1] };

  return { group: "project", relativePath: null };
}

export function availableDocumentFilters(documents: readonly ChatDocument[]): DocumentFilterOption[] {
  const counts = new Map<DocumentCategory, number>();
  for (const document of documents) {
    const category = documentCategory(document);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const active = CATEGORY_META
    .filter(({ id }) => (counts.get(id) ?? 0) > 0)
    .map(({ id, label }) => ({ id: id as DocumentFilter, label, count: counts.get(id) ?? 0 }));
  return [{ id: "all", label: t("All"), count: documents.length }, ...active];
}

export function groupDocuments(
  documents: readonly ChatDocument[],
  options: { cwd?: string | null; home?: string | null; filter?: DocumentFilter } = {},
): DocumentGroupSection[] {
  const filter = options.filter ?? "all";
  const buckets: Record<DocumentGroupId, DocumentGroupItem[]> = {
    project: [],
    pad: [],
    attachments: [],
  };

  for (const document of documents) {
    const category = documentCategory(document);
    if (filter !== "all" && category !== filter) continue;
    const { group, relativePath } = classifyDocumentPath(document.path);
    if (group === "attachments") {
      const baseName = stripUuidPrefix(document.name || pathName(document.path));
      buckets.attachments.push({
        document,
        group,
        category,
        displayName: baseName,
        treePath: baseName,
      });
    } else if (group === "pad") {
      const padPath = relativePath ?? pathName(document.path);
      buckets.pad.push({
        document,
        group,
        category,
        displayName: document.label?.trim() || pathName(padPath),
        treePath: padPath,
      });
    } else {
      const shownPath = displayPath(document.path, { cwd: options.cwd, home: options.home });
      buckets.project.push({
        document,
        group,
        category,
        displayName: document.label?.trim() || document.name || pathName(document.path),
        treePath: shownPath,
      });
    }
  }

  // Disambiguate stripped attachment names that collide (e.g. multiple pasted `image.png`).
  const nameTotals = new Map<string, number>();
  for (const item of buckets.attachments) {
    const key = item.displayName.toLowerCase();
    nameTotals.set(key, (nameTotals.get(key) ?? 0) + 1);
  }
  const nameSeen = new Map<string, number>();
  for (const item of buckets.attachments) {
    const key = item.displayName.toLowerCase();
    if ((nameTotals.get(key) ?? 0) > 1) {
      const next = (nameSeen.get(key) ?? 0) + 1;
      nameSeen.set(key, next);
      const uniqueLabel = `${item.displayName} · #${next}`;
      item.displayName = uniqueLabel;
      item.treePath = uniqueLabel;
    }
  }

  return GROUP_META
    .map((meta) => ({ ...meta, items: buckets[meta.id] }))
    .filter((section) => section.items.length > 0);
}
