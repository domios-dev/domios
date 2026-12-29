import { attachmentPathName, serializeDsBlock, t, tp } from "@codeterm/chat-core";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Code2, Copy, Check, Eye, RefreshCw } from "lucide-react";
import { CodeBlock } from "./CodeBlock";
import { FullscreenOverlay, useFullscreenViewer } from "./FullscreenOverlay";
import { loadHtmlFile } from "./htmlFileLoader";
import { PreviewHeader } from "./PreviewHeader";
import { usePreviewFrame } from "./usePreviewFrame";
import { stableContentHash } from "./chatRowUiState";
import { localArtifactMemory, localArtifactMemoryKey } from "./localArtifactMemory";
import "./previewFrames.css";

export const HTML_PREVIEW_LENGTH_LIMIT = 200_000;
export const HTML_PREVIEW_MESSAGE_SOURCE = "ct-html-preview";
export const HTML_PREVIEW_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox";
const HTML_PREVIEW_MAX_FILE_BYTES = 5 * 1024 * 1024;
const HTML_TAILWIND_RUNTIME = typeof __CODETERM_HTML_TAILWIND_RUNTIME__ === "string"
  ? __CODETERM_HTML_TAILWIND_RUNTIME__
  : "";
const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
].join("; ");

function isDesktopHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function buildPreviewBridge(isDesktop: boolean, token: string): string {
  return `<script>(function(){
var isDesktop=${isDesktop ? "true" : "false"};
var localFileExt=/\\.(?:html?|css|js|mjs|cjs|ts|tsx|jsx|json|md|txt|csv|tsv|xml|yml|yaml|pdf|png|jpe?g|gif|webp|svg|ico|mp3|wav|mp4|webm|mov|zip|gz|tar|wasm|rs|py|go|sh|ps1|exe|dll)$/i;
var safeExternal=function(raw){var v=(raw||'').trim();if(!v)return null;if(/^(?:https?:\\/\\/[^\\s]+|mailto:[^\\s]+|tel:[^\\s]+)$/i.test(v))return v;if(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}(?::\\d{1,5})?(?:[/?#][^\\s]*)?$/i.test(v)&&(v.toLowerCase().indexOf('www.')===0||v.indexOf('/')!==-1||!localFileExt.test(v)))return 'https://'+v;return null};
var prepLink=function(a){var raw=(a.getAttribute('href')||'').trim();if(!raw)return null;if(raw.charAt(0)==='#'){a.removeAttribute('target');return '#'}var next=safeExternal(raw);if(!next)return null;if(next!==raw)a.setAttribute('href',next);if(/^(?:mailto|tel):/i.test(next)&&!isDesktop){a.removeAttribute('target');}else{a.setAttribute('target','_blank');a.setAttribute('rel','noopener noreferrer');}return next};
var blockUnsafe=function(event){if(event.type==='auxclick'&&event.button!==1)return;var t=event.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;if(!prepLink(a)){event.preventDefault();event.stopPropagation()}};
var openExternal=function(event){if(event.defaultPrevented)return;if(event.type==='click'&&event.button!==0)return;if(event.type==='auxclick'&&event.button!==1)return;var t=event.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;var next=prepLink(a);if(!next||next==='#')return;if(/^(?:mailto|tel):/i.test(next)&&!isDesktop)return;if(event.type==='click'){var sel=window.getSelection&&window.getSelection();if(sel&&!sel.isCollapsed&&sel.toString().length>0){event.preventDefault();return}}if(event.isTrusted){event.preventDefault();window.open(next,'_blank','noopener,noreferrer')}};
document.addEventListener('click',blockUnsafe,true);
document.addEventListener('auxclick',blockUnsafe,true);
window.addEventListener('click',openExternal,false);
window.addEventListener('auxclick',openExternal,false);
var scanLinks=function(){var all=document.querySelectorAll('a[href]');for(var i=0;i<all.length;i+=1)prepLink(all[i])};
document.addEventListener('keydown',function(event){if(event.key==='Escape'){event.preventDefault();parent.postMessage({source:'ct-html-preview',action:'close'},'*')}});
window.addEventListener('message',function(event){var d=event.data;if(event.source===parent&&d&&d.source==='ct-html-preview'&&typeof d.zoom==='number'&&d.zoom>0&&d.zoom<=1){document.documentElement.style.zoom=d.zoom===1?'':String(d.zoom)}});
var reportSize=function(){var body=document.body.getBoundingClientRect();var range=document.createRange();range.selectNodeContents(document.body);var bounds=range.getBoundingClientRect();var bottom=parseFloat(getComputedStyle(document.body).paddingBottom)||0;parent.postMessage({source:'ct-html-preview',action:'size',token:${JSON.stringify(token)},width:innerWidth,height:Math.ceil(Math.max(body.height,bounds.bottom-body.top+bottom))},'*')};
window.addEventListener('load',function(){scanLinks();if(document.fonts&&document.fonts.ready)document.fonts.ready.then(reportSize);else reportSize()});
window.addEventListener('resize',reportSize);
document.addEventListener('DOMContentLoaded',function(){scanLinks()});
scanLinks();
})();<\/script>`;
}

export type HtmlPreviewDocumentAttrs = {
  htmlClass?: string;
  bodyClass?: string;
  bodyStyle?: string;
};

export type SanitizedLocalHtml = HtmlPreviewDocumentAttrs & { html: string; removed: number };

export function htmlPreviewIdentity(source: string, attrs?: HtmlPreviewDocumentAttrs): string {
  return stableContentHash(`${source}\0${attrs?.htmlClass ?? ""}\0${attrs?.bodyClass ?? ""}\0${attrs?.bodyStyle ?? ""}`);
}

export function sanitizeLocalHtml(source: string): SanitizedLocalHtml {
  const raw = String(source || "");
  const Parser = typeof window !== "undefined" && typeof window.DOMParser === "function"
    ? window.DOMParser
    : typeof DOMParser === "function"
      ? DOMParser
      : null;
  const parsed = Parser
    ? new Parser().parseFromString(raw, "text/html")
    : (() => {
        const fallback = document.implementation.createHTMLDocument("");
        fallback.documentElement.innerHTML = raw;
        return fallback;
      })();
  let removed = 0;
  const safeEmbeddedMedia = /^(?:data:(?:image\/(?!svg\+xml)|audio\/|video\/)|blob:)/i;
  const safeCssFragment = /^#[A-Za-z0-9_.:-]+$/;
  const safeAnchorHref = /^(?:https?:\/\/[^\s]+|mailto:[^\s]+|tel:[^\s]+)$/i;
  const bareAnchorDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#][^\s]*)?$/i;
  const localFileExt = /\.(?:html?|css|js|mjs|cjs|ts|tsx|jsx|json|md|txt|csv|tsv|xml|yml|yaml|pdf|png|jpe?g|gif|webp|svg|ico|mp3|wav|mp4|webm|mov|zip|gz|tar|wasm|rs|py|go|sh|ps1|exe|dll)$/i;
  const safeAnchorFragment = /^#[A-Za-z0-9_.:-]*$/;
  const styleTargets: Array<
    | { kind: "style"; node: Element }
    | { kind: "attr"; element: Element; name: string; value: string }
  > = [];
  parsed.querySelectorAll("script,noscript,iframe,object,embed,link,meta,base").forEach((node) => {
    node.remove();
    removed += 1;
  });
  parsed.querySelectorAll("form").forEach((form) => {
    form.replaceWith(...Array.from(form.childNodes));
    removed += 1;
  });
  parsed.querySelectorAll("style").forEach((style) => {
    styleTargets.push({ kind: "style", node: style });
  });
  parsed.querySelectorAll("*").forEach((element) => {
    let safeExternalHref: string | null = null;
    Array.from(element.attributes).forEach((attribute) => {
      const name = attribute.name.toLowerCase();
      if (name === "href") {
        if (element.tagName === "A") {
          const val = attribute.value.trim();
          if (safeAnchorFragment.test(val)) {
            element.setAttribute("href", val);
            return;
          }
          if (safeAnchorHref.test(val)) {
            safeExternalHref = val;
            element.setAttribute("href", val);
            return;
          }
          if (bareAnchorDomain.test(val) && (val.toLowerCase().startsWith("www.") || val.includes("/") || !localFileExt.test(val))) {
            safeExternalHref = `https://${val}`;
            element.setAttribute("href", safeExternalHref);
            return;
          }
        }
        element.removeAttribute(attribute.name);
        removed += 1;
        return;
      }
      if (name.startsWith("on") || ["xlink:href", "srcdoc", "srcset", "action", "formaction", "ping", "target", "download"].includes(name)) {
        element.removeAttribute(attribute.name);
        removed += 1;
        return;
      }
      if ((name === "src" || name === "poster") && !safeEmbeddedMedia.test(attribute.value.trim())) {
        element.removeAttribute(attribute.name);
        removed += 1;
        return;
      }
      if (name === "style") {
        styleTargets.push({ kind: "attr", element, name: attribute.name, value: attribute.value });
      }
    });
    if (safeExternalHref && !/^(?:mailto|tel):/i.test(safeExternalHref)) {
      element.setAttribute("target", "_blank");
      element.setAttribute("rel", "noopener noreferrer");
    }
  });
  // Anonymous callbacks keep `sanitizeLocalHtml.toString()` free of bundler `__name` helpers inside `CODETERM_HTML_RUNTIME`.
  styleTargets.forEach((entry) => {
    const initial = entry.kind === "style" ? (entry.node.textContent || "") : entry.value;
    let css = initial.replace(/\/\*[\s\S]*?\*\//g, "");
    css = css.replace(/@import\b(?:[^;{}()"']|\([^)]*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*(?:;|$)/gi, () => {
      removed += 1;
      return "";
    });
    css = css.replace(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (match, dq?: string, sq?: string, bare?: string) => {
      const target = (dq ?? sq ?? bare ?? "").trim();
      if (safeCssFragment.test(target) || safeEmbeddedMedia.test(target)) {
        return match;
      }
      removed += 1;
      return "none";
    });
    css = css.replace(/expression\s*\([^)]*\)/gi, () => {
      removed += 1;
      return "none";
    });
    css = css.replace(/(?:behavior|-moz-binding)\s*:[^;{}]*/gi, () => {
      removed += 1;
      return "";
    });
    const decoded = css.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([^\r\n\f])/g, (_, hex: string | undefined, ch: string | undefined) => {
      if (ch !== undefined) return ch;
      const code = Number.parseInt(hex || "", 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
    let cleaned = css.trim();
    if (/(?:@import|expression\s*\(|behavior\s*:|-moz-binding\s*:)/i.test(decoded) || (/url\s*\(/i.test(decoded) && !/url\s*\(/i.test(css))) {
      removed += 1;
      cleaned = "";
    }
    if (!cleaned) {
      if (entry.kind === "style") entry.node.remove();
      else entry.element.removeAttribute(entry.name);
    } else if (cleaned !== initial) {
      if (entry.kind === "style") entry.node.textContent = cleaned;
      else entry.element.setAttribute(entry.name, cleaned);
    }
  });
  const styles = parsed.head ? Array.from(parsed.head.querySelectorAll("style"), (style) => style.outerHTML).join("") : "";
  const htmlClass = parsed.documentElement?.getAttribute("class")?.trim() || undefined;
  const bodyClass = parsed.body?.getAttribute("class")?.trim() || undefined;
  const bodyStyle = parsed.body?.getAttribute("style")?.trim() || undefined;
  const result: SanitizedLocalHtml = {
    html: `${styles}${parsed.body ? parsed.body.innerHTML : ""}`,
    removed,
  };
  if (htmlClass) result.htmlClass = htmlClass;
  if (bodyClass) result.bodyClass = bodyClass;
  if (bodyStyle) result.bodyStyle = bodyStyle;
  return result;
}

const CODETERM_HTML_RUNTIME = `<script>(function(){
var clamp=function(value,min,max){return Math.min(max,Math.max(min,Number(value)||0))};
var sanitizeLocalHtml=${sanitizeLocalHtml.toString()};
var help=Object.freeze({version:1,styling:"Tailwind CSS v4 utilities, hover/focus variants, transitions and animations",animation:"ct.animate(target,keyframes,options) clamps duration, delay and iterations",files:"ct.file.pick(options) reads one user-selected file; ct.file.renderHtml(options) safely renders selected HTML without scripts, navigation, forms, or external URLs; max 5 MiB",network:"Direct network access is disabled"});
var animate=function(target,keyframes,options){var nodes=typeof target==='string'?Array.from(document.querySelectorAll(target)):target instanceof Element?[target]:Array.from(target||[]);var input=options||{};var safe={duration:clamp(input.duration||300,0,10000),delay:clamp(input.delay||0,0,2000),iterations:clamp(input.iterations||1,1,5),easing:typeof input.easing==='string'?input.easing:'ease',fill:['none','forwards','backwards','both'].includes(input.fill)?input.fill:'both'};return nodes.filter(function(node){return node&&typeof node.animate==='function'}).map(function(node){return node.animate(keyframes,safe)})};
var pick=function(options){var config=options||{};return new Promise(function(resolve,reject){var input=document.createElement('input');input.type='file';input.accept=typeof config.accept==='string'?config.accept.slice(0,256):'';input.style.display='none';input.addEventListener('change',function(){var file=input.files&&input.files[0];input.remove();if(!file){resolve(null);return}var limit=Math.min(${HTML_PREVIEW_MAX_FILE_BYTES},Math.max(1,Number(config.maxBytes)||${HTML_PREVIEW_MAX_FILE_BYTES}));if(file.size>limit){reject(new Error('Selected file exceeds '+limit+' bytes'));return}var reader=new FileReader();reader.onerror=function(){reject(new Error('Unable to read selected file'))};reader.onload=function(){resolve({name:file.name,type:file.type,size:file.size,data:reader.result})};if(config.as==='text')reader.readAsText(file);else if(config.as==='arrayBuffer')reader.readAsArrayBuffer(file);else reader.readAsDataURL(file)});document.body.appendChild(input);input.click()})};
var renderHtml=function(options){var config=options||{};return pick({accept:typeof config.accept==='string'?config.accept:'.html,text/html',as:'text',maxBytes:config.maxBytes}).then(function(file){if(!file)return null;var result=sanitizeLocalHtml(file.data);var target=document.body;if(config.target instanceof Element)target=config.target;else if(typeof config.target==='string'){try{target=document.querySelector(config.target)||document.body}catch(_){target=document.body}}target.replaceChildren();var banner=document.createElement('div');banner.setAttribute('data-ct-local-html-warning','');banner.style.cssText='display:block!important;padding:8px 10px!important;margin:0 0 10px!important;border:1px solid #d29922!important;border-radius:8px!important;background:#3b2e00!important;color:#f0c36a!important;font:600 12px/1.4 system-ui!important';banner.textContent='Local untrusted HTML · '+file.name+' · scripts and external access removed';var content=document.createElement('div');content.setAttribute('data-ct-local-html','');content.innerHTML=result.html;target.append(banner,content);return Object.freeze({name:file.name,type:file.type,size:file.size,removed:result.removed})})};
window.ct=Object.freeze({version:1,help:function(){return help},animate:animate,theme:function(){var style=getComputedStyle(document.documentElement);return Object.freeze({background:style.getPropertyValue('--ct-bg').trim(),foreground:style.getPropertyValue('--ct-fg').trim(),accent:style.getPropertyValue('--ct-accent').trim()})},file:Object.freeze({pick:pick,renderHtml:renderHtml})});
})();<\/script>`;

function inlineScript(source: string): string {
  return `<script>${source.replace(/<\/script/gi, "<\\/script")}<\/script>`;
}

export type ThemeVars = { bg: string; fg: string; accent: string; muted: string; border: string };
type FileSourceState =
  | { status: "idle" | "loading"; source: ""; error: "" }
  | { status: "ready"; source: string; error: "" }
  | { status: "error"; source: ""; error: string };

export function readThemeVars(): ThemeVars {
  const fallback = { bg: "#0d1117", fg: "#c9d1d9", accent: "#58a6ff", muted: "#8b949e", border: "#30363d" };
  if (typeof window === "undefined") {
    return fallback;
  }
  const style = window.getComputedStyle(document.documentElement);
  const pick = (name: string, backup: string) => style.getPropertyValue(name).trim() || backup;
  return {
    bg: pick("--ct-bg", fallback.bg),
    fg: pick("--ct-fg", fallback.fg),
    accent: pick("--ct-accent", fallback.accent),
    muted: pick("--ct-muted-fg", fallback.muted),
    border: pick("--ct-border", fallback.border),
  };
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildHtmlPreviewDocument(
  source: string,
  theme: ThemeVars,
  tailwindRuntime = HTML_TAILWIND_RUNTIME,
  attrs?: HtmlPreviewDocumentAttrs,
  isDesktop = isDesktopHost(),
): string {
  const htmlClass = attrs?.htmlClass ? ` class="${escapeHtmlAttr(attrs.htmlClass)}"` : "";
  const bodyClass = attrs?.bodyClass ? ` class="${escapeHtmlAttr(attrs.bodyClass)}"` : "";
  const bodyStyle = attrs?.bodyStyle ? ` style="${escapeHtmlAttr(attrs.bodyStyle)}"` : "";
  return `<!doctype html><html${htmlClass}><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">
<style>
:root{--ct-bg:${theme.bg};--ct-fg:${theme.fg};--ct-accent:${theme.accent};--ct-muted-fg:${theme.muted};--ct-border:${theme.border};color-scheme:light dark}
html,body{margin:0;background:${theme.bg};color:${theme.fg};font:13px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
body{padding:12px}
a{color:${theme.accent}}
::-webkit-scrollbar{width:4px;height:4px}
::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}
::-webkit-scrollbar-button{display:none}
::-webkit-scrollbar-thumb{border-radius:99px;background:color-mix(in srgb,${theme.bg} 75%,${theme.fg})}
</style></head><body${bodyClass}${bodyStyle}>${source}${tailwindRuntime ? inlineScript(tailwindRuntime) : ""}${CODETERM_HTML_RUNTIME}${buildPreviewBridge(isDesktop, htmlPreviewIdentity(source, attrs))}</body></html>`;
}

function PreviewFrame({ doc, frameRef }: { doc: string; frameRef: React.RefObject<HTMLIFrameElement | null> }) {
  return <SandboxedHtmlFrame ref={frameRef} doc={doc} title={t("HTML preview")} testId="chat-html-preview-frame"
    className="block h-full min-h-0 w-full border-0" style={{ background: "var(--ct-bg)" }} />;
}

/** The one ds-html sandbox: opaque origin, CSP in `doc`, and popup-capable external links. */
export function SandboxedHtmlFrame({ ref, doc, title, testId, className, style }: {
  ref?: React.Ref<HTMLIFrameElement>;
  doc: string;
  title: string;
  testId: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  return <iframe ref={ref} title={title} data-testid={testId} sandbox={HTML_PREVIEW_SANDBOX} referrerPolicy="no-referrer" srcDoc={doc} className={className} style={style} />;
}

type HtmlPreviewProps = ({ text: string; filePath?: never } | { filePath: string; text?: never }) & {
  fullscreenRequest?: number;
  bare?: boolean;
  onOpen?: () => void;
  renderError?: (error: string) => React.ReactNode;
};
export function HtmlPreviewBlock({ text = "", filePath, fullscreenRequest = 0, bare = false, renderError, onOpen }: HtmlPreviewProps) {
  const outerFullscreen = useFullscreenViewer();
  const tabId = useLocalArtifactTabId();
  const normalizedText = useMemo(() => filePath ? serializeDsBlock({ kind: "page", src: filePath }) : text.replace(/\r/g, ""), [text, filePath]);
  const [fileSource, setFileSource] = useState<FileSourceState>(() => {
    const cached = filePath ? localArtifactMemory.get(localArtifactMemoryKey(filePath, "page", tabId)) : null;
    return cached ? { status: "ready", source: cached.data, error: "" } : { status: "idle", source: "", error: "" };
  });
  const requestGeneration = useRef(0);
  const oversized = !filePath && normalizedText.length > HTML_PREVIEW_LENGTH_LIMIT;
  const [showCode, setShowCode] = useState(oversized);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const inReader = isFullscreen || Boolean(outerFullscreen);
  useEffect(() => { if (fullscreenRequest) setIsFullscreen(true); }, [fullscreenRequest]);
  const [copied, setCopied] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const fullscreenRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const dismissFullscreen = useCallback(() => setIsFullscreen(false), []);
  const theme = useMemo(() => readThemeVars(), []);
  const sanitizedFile = useMemo(
    () => (filePath && fileSource.status === "ready" ? sanitizeLocalHtml(fileSource.source) : null),
    [filePath, fileSource],
  );
  const previewSource = filePath ? (sanitizedFile?.html ?? "") : normalizedText;
  const token = useMemo(() => htmlPreviewIdentity(previewSource, sanitizedFile ?? undefined), [previewSource, sanitizedFile]);
  const currentToken = useRef(token);
  currentToken.current = token;
  const sourceReady = !filePath || fileSource.status === "ready";
  const cacheable = useMemo(() => sourceReady && !/<(?:script|img|video|audio|canvas|iframe|object|embed)\b|@keyframes|(?:animation|transition)\s*:/i.test(previewSource), [sourceReady, previewSource]);
  const frame = usePreviewFrame({ identity: `${tabId ?? ""}\0html\0${filePath ?? token}\0${bare}`, html: true,
    complete: false, contentKey: token, sourceKey: cacheable ? token : undefined, expanded: inReader });
  const bindFrame = useCallback((node: HTMLDivElement | null) => {
    blockRef.current = node; frame.frameRef.current = node;
  }, [frame.frameRef]);
  useLayoutEffect(() => {
    const receive = (event: MessageEvent) => {
      const source = iframeRef.current;
      const data = event.data;
      if (!source?.contentWindow || event.source !== source.contentWindow || !data || data.source !== HTML_PREVIEW_MESSAGE_SOURCE
        || data.action !== "size" || data.token !== currentToken.current || typeof data.height !== "number"
        || !Number.isFinite(data.height) || data.height <= 0 || typeof data.width !== "number" || !Number.isFinite(data.width) || data.width < 0
        || (source.clientWidth > 0 && Math.abs(data.width - source.clientWidth) > 1)) return;
      frame.measuredHeight(data.height);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [frame.measuredHeight]);
  const doc = useMemo(
    () => buildHtmlPreviewDocument(previewSource, theme, HTML_TAILWIND_RUNTIME, sanitizedFile ?? undefined),
    [previewSource, theme, sanitizedFile],
  );
  const sourceText = fileSource.status === "ready" ? fileSource.source : normalizedText;
  const lineCountValue = useMemo(
    () => sourceText.replace(/\n$/, "").split("\n").length,
    [sourceText],
  );

  const reading = useRef<AbortController | null>(null);
  const reloadFile = useCallback(async () => {
    if (!filePath) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const generation = requestGeneration.current + 1;
    requestGeneration.current = generation;
    setFileSource(current => current.status === "ready" ? current : { status: "loading", source: "", error: "" });
    try {
      const source = await loadHtmlFile(filePath, tabId, undefined, controller.signal);
      if (requestGeneration.current === generation) {
        localArtifactMemory.set(localArtifactMemoryKey(filePath, "page", tabId), { data: source, media_type: "text/html" });
        setFileSource(current => current.status === "ready" && current.source === source ? current : { status: "ready", source, error: "" });
      }
    } catch (error) {
      if (requestGeneration.current === generation) {
        localArtifactMemory.delete(localArtifactMemoryKey(filePath, "page", tabId));
        setFileSource({ status: "error", source: "", error: error instanceof Error ? error.message : String(error) });
      }
    }
  }, [filePath, tabId]);

  useEffect(() => {
    if (!filePath) {
      requestGeneration.current += 1;
      setFileSource({ status: "idle", source: "", error: "" });
      return;
    }
    void reloadFile();
    return () => { requestGeneration.current += 1; reading.current?.abort(); };
  }, [filePath, reloadFile]);

  const copySource = useCallback(async (event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(sourceText);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, [sourceText]);

  useEffect(() => {
    setCopied(false);
  }, [sourceText]);

  const openFullscreen = (event?: React.MouseEvent) => {
    event?.stopPropagation();
    if (event?.currentTarget instanceof HTMLElement) event.currentTarget.focus();
    setIsFullscreen(true);
    onOpen?.();
  };
  const toolbar = () => (
    <div className="flex select-none items-center gap-1.5 px-2 py-1.5 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
      <span className="font-medium" style={{ color: "var(--ct-fg)" }}>HTML</span>
      {filePath && <span className="min-w-0 max-w-[16rem] truncate" title={filePath}>{filePath}</span>}
      <span className="opacity-70">·</span>
      <span className="w-20 shrink-0 truncate tabular-nums opacity-70" title={tp("{count} line", "{count} lines", lineCountValue)}>{tp("{count} line", "{count} lines", lineCountValue)}</span>
      {oversized && <span className="opacity-70">· too large to preview</span>}
      <span className="ml-auto" />
      {filePath && (
        <button
          type="button"
          aria-label={t("Reload")}
          onClick={(event) => {
            event.stopPropagation();
            void reloadFile();
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
          style={{ color: "var(--ct-muted-fg)" }}
          title={filePath}
        >
          <RefreshCw size={12} />
          <span className="hidden sm:inline">Reload</span>
        </button>
      )}
      {!oversized && (
        <button
          type="button"
          aria-label={showCode ? t("Preview") : t("Code")}
          onClick={(event) => {
            event.stopPropagation();
            setShowCode((value) => !value);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          {showCode ? <Eye size={12} /> : <Code2 size={12} />}
          <span className="hidden w-14 truncate sm:inline-block">{showCode ? t("Preview") : t("Code")}</span>
        </button>
      )}
      <button
        type="button"
        onClick={copySource}
        aria-label="Copy code"
        title={copied ? t("Copied") : t("Copy code")}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
        style={{ color: "var(--ct-muted-fg)" }}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span className="hidden w-16 truncate sm:inline-block">{copied ? t("Copied") : t("Copy")}</span>
      </button>
    </div>
  );

  const body = () => {
    if (filePath && (fileSource.status === "idle" || fileSource.status === "loading")) {
      return <div className="p-4 text-xs text-[var(--ct-muted-fg)]">Loading local HTML…</div>;
    }
    if (filePath && fileSource.status === "error") {
      return <div className="p-4 text-xs">
        {renderError ? renderError(fileSource.error) : <p role="alert">{fileSource.error}</p>}
        <button type="button" className="ct-media-btn" onClick={() => void reloadFile()}>{t("Try again")}</button>
      </div>;
    }
    return showCode ? (
      <div className="min-h-0">
        <CodeBlock text={sourceText} language="html" />
      </div>
    ) : (
      <PreviewFrame doc={doc} frameRef={iframeRef} />
    );
  };

  return (
    <div ref={bindFrame} className={outerFullscreen ? "flex min-h-0 w-full flex-1 flex-col" : "ct-preview-card ct-preview-frame"}
      style={outerFullscreen ? { height: "auto" } : undefined} data-preview-kind="html" data-testid="chat-html-block">
      {!bare && !outerFullscreen && <PreviewHeader name={filePath ? attachmentPathName(filePath) : "HTML"} path={filePath}
        openLabel={t("Fullscreen")} title={t("Open in fullscreen")} onOpen={openFullscreen} />}
      <FullscreenOverlay panelRef={fullscreenRef} open={isFullscreen} header={inReader ? toolbar() : undefined} label={t("Fullscreen HTML page")} onClose={dismissFullscreen} returnFocusRef={blockRef}>
        <div
          role="region" aria-label={t("HTML preview")} tabIndex={0}
          ref={frame.bodyRef}
          className={inReader ? "flex min-h-0 flex-1 flex-col overflow-auto" : "ct-preview-viewport ct-preview-body"}
          style={{ background: "var(--ct-bg)" }}
        >
          <div ref={frame.contentRef} className="ct-preview-content"
            style={inReader ? { display: "flex", flexDirection: "column", flex: 1, minHeight: 0 } : undefined}>{body()}</div>
        </div>
      </FullscreenOverlay>
    </div>
  );
}
