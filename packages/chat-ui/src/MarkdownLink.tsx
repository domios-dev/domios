import React, { type ComponentProps } from "react";
import { defaultUrlTransform } from "react-markdown";
import { FILE_EXTENSIONS } from "./bareDomains";
import { useLocalArtifactTabId } from "./LocalArtifactScope";

type LinkOpener = (url: string) => Promise<unknown>;
type LocalFileOpener = (path: string, tabId?: string) => boolean | Promise<boolean>;

let opener: LinkOpener | null = null;
let allowsInternalLink: ((url: string) => boolean) | null = null;
let localFileOpener: LocalFileOpener | null = null;

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;
const SCHEMELESS_DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#].*)?$/i;
const LOCALHOST_WITH_PORT = /^localhost:\d{1,5}(?:[/?#].*)?$/i;
const PLAIN_URL_RE = /(?:https?:\/\/[^\s"'<>`│╭╮╰╯─]+|www\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#][^\s"'<>`│╭╮╰╯─]*)?|mailto:[^@\s"'<>`]+@[^\s"'<>`]+\.[a-z]{2,63}|tel:\+?[0-9][0-9().\-]{2,20})/gi;

export function configureMarkdownLinkOpener(next: LinkOpener | null, allowsInternal?: (url: string) => boolean): void {
  opener = next;
  allowsInternalLink = next ? allowsInternal ?? null : null;
}

export function configureMarkdownLocalFileOpener(next: LocalFileOpener | null): void {
  localFileOpener = next;
}

function localFileUrl(href: string): string | null {
  if (/^[a-z]:[\\/]/i.test(href)) return new URL(`file:///${href.replaceAll("\\", "/")}`).href;
  if (href.startsWith("/") && !href.startsWith("//")) return new URL(`file://${href}`).href;
  if (!href.startsWith("file:")) return null;
  try {
    const url = new URL(href);
    return !url.hostname || url.hostname === "localhost" ? url.href : null;
  } catch {
    return null;
  }
}

function localFilePath(href: string): string | null {
  if (/^[a-z]:[\\/]/i.test(href)) return href;
  if (href.startsWith("/") && !href.startsWith("//")) return href;
  if (!href.startsWith("file:")) return null;
  try {
    const url = new URL(href);
    if (url.hostname && url.hostname !== "localhost") return null;
    const decoded = decodeURIComponent(url.pathname);
    return /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
}

function normalizeSchemelessDomain(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return null;
  if (LOCALHOST_WITH_PORT.test(trimmed)) return `http://${trimmed}`;
  if (!SCHEMELESS_DOMAIN.test(trimmed)) return null;
  const host = trimmed.split(/[/?#:]/)[0];
  const suffix = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
  if (!trimmed.includes("/") && !host.toLowerCase().startsWith("www.") && FILE_EXTENSIONS.has(suffix)) {
    return null;
  }
  return `https://${trimmed}`;
}

type ResolvedMarkdownTarget =
  | { kind: "local_file"; path: string; url: string }
  | { kind: "external"; url: string };

function resolveMarkdownLinkTarget(href: string, allowLocalFiles = false): ResolvedMarkdownTarget | null {
  const trimmed = href.trim();
  if (!trimmed || CONTROL_OR_SPACE.test(trimmed)) return null;
  if (allowsInternalLink?.(trimmed)) return { kind: "external", url: trimmed };
  if (allowLocalFiles) {
    const fileUrl = localFileUrl(trimmed);
    const filePath = localFilePath(trimmed);
    if (fileUrl && filePath) return { kind: "local_file", path: filePath, url: fileUrl };
  }
  const normalizedDomain = normalizeSchemelessDomain(trimmed);
  if (normalizedDomain) return { kind: "external", url: normalizedDomain };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    return url.host ? { kind: "external", url: trimmed } : null;
  }
  if (url.protocol === "mailto:" || url.protocol === "tel:") {
    return url.pathname.trim().length > 0 ? { kind: "external", url: trimmed } : null;
  }
  return null;
}

export function isOpenableMarkdownLink(href: string, allowLocalFiles = false): boolean {
  return resolveMarkdownLinkTarget(href, allowLocalFiles) !== null;
}

function openBrowserUrl(url: string): void {
  if (/^(?:mailto|tel):/i.test(url) && typeof document !== "undefined" && document.body) {
    const link = document.createElement("a");
    link.href = url;
    link.rel = "noopener noreferrer";
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function markdownUrlTransform(url: string, key: string, allowLocalFiles = false): string {
  if (key === "href") {
    const trimmed = url.trim();
    if (trimmed.startsWith("#")) return trimmed;
    if (allowsInternalLink?.(trimmed) || (allowLocalFiles && localFileUrl(trimmed))) return trimmed;
    if (/^(?:mailto|tel):[^\s]+$/i.test(trimmed)) return trimmed;
    const normalized = normalizeSchemelessDomain(trimmed);
    if (normalized) return normalized;
  }
  return defaultUrlTransform(url);
}

export async function openMarkdownLink(href: string, allowLocalFiles = false, tabId?: string): Promise<void> {
  const resolved = resolveMarkdownLinkTarget(href, allowLocalFiles);
  if (!resolved) {
    throw new Error("This markdown link is not allowed");
  }
  if (resolved.kind === "local_file") {
    if (localFileOpener && await localFileOpener(resolved.path, tabId)) return;
  }
  if (opener) await opener(resolved.url);
  else openBrowserUrl(resolved.url);
}

export function MarkdownLink({ href, onClick, onAuxClick, allowLocalFiles = false, ...props }: ComponentProps<"a"> & { allowLocalFiles?: boolean }) {
  const tabId = useLocalArtifactTabId();
  const trimmedHref = href?.trim();
  const isFragment = Boolean(trimmedHref?.startsWith("#"));
  const resolvedHref = trimmedHref && !isFragment ? (normalizeSchemelessDomain(trimmedHref) ?? trimmedHref) : trimmedHref;

  function activate(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.type === "auxclick" && event.button !== 1) return;
    if (event.type === "auxclick") onAuxClick?.(event);
    else onClick?.(event);
    const handled = event.defaultPrevented;
    event.preventDefault();
    if (handled || !trimmedHref) return;
    if (event.type === "click" && typeof window !== "undefined") {
      const selection = window.getSelection?.();
      if (selection && !selection.isCollapsed && selection.toString().length > 0) return;
    }
    if (isFragment) {
      let id = trimmedHref.slice(1);
      try { id = decodeURIComponent(id); } catch { /* keep literal */ }
      if (id && typeof document !== "undefined") {
        document.getElementById(id)?.scrollIntoView?.();
      }
      return;
    }
    void openMarkdownLink(trimmedHref, allowLocalFiles, tabId).catch(() => {});
  }

  return (
    <a
      {...props}
      href={resolvedHref}
      target={isFragment ? undefined : "_blank"}
      rel={isFragment ? undefined : "noopener noreferrer"}
      onClick={activate}
      onAuxClick={activate}
    />
  );
}

function trimPlainUrl(raw: string): string {
  let result = raw.replace(/[.,;:!?]+$/, "");
  while (/[)\]}]$/.test(result)) {
    const close = result[result.length - 1];
    const open = ({ ")": "(", "]": "[", "}": "{" } as Record<string, string>)[close];
    if (result.split(close).length <= result.split(open).length) break;
    result = result.slice(0, -1).replace(/[.,;:!?]+$/, "");
  }
  return result;
}

export function hasLinkifiableUrl(text: string): boolean {
  if (!text.includes(":") && !/www\./i.test(text)) return false;
  PLAIN_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_URL_RE.exec(text)) !== null) {
    const raw = match[0];
    if (/^www\./i.test(raw)) {
      const before = text[match.index - 1] ?? "";
      if (/[\w@./\\:-]/.test(before)) continue;
    }
    const display = trimPlainUrl(raw);
    const href = /^www\./i.test(display) ? `https://${display}` : display;
    if (display && isOpenableMarkdownLink(href)) return true;
  }
  return false;
}

export function LinkifiedText({ text, linkClassName }: { text: string; linkClassName?: string }) {
  if (!text.includes(":") && !/www\./i.test(text)) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  PLAIN_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_URL_RE.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (/^www\./i.test(raw)) {
      const before = text[start - 1] ?? "";
      if (/[\w@./\\:-]/.test(before)) continue;
    }
    const display = trimPlainUrl(raw);
    const href = /^www\./i.test(display) ? `https://${display}` : display;
    if (!display || !isOpenableMarkdownLink(href)) continue;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <MarkdownLink
        key={start}
        href={href}
        className={linkClassName ?? "underline decoration-[color-mix(in_srgb,var(--ct-accent)_40%,transparent)] underline-offset-2 hover:decoration-[var(--ct-accent)]"}
        style={{ color: "var(--ct-accent)" }}
      >
        {display}
      </MarkdownLink>,
    );
    cursor = start + display.length;
  }
  if (parts.length === 0) return <>{text}</>;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}
