import { serializeDsBlock } from "@codeterm/chat-core";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code2, Copy, Check, Eye, Maximize2, RefreshCw } from "lucide-react";
import { CodeBlock } from "./CodeBlock";
import { FullscreenOverlay, useFullscreenViewer } from "./FullscreenOverlay";
import { loadHtmlFile } from "./htmlFileLoader";

export const HTML_PREVIEW_MIN_HEIGHT = 80;
export const HTML_PREVIEW_MAX_HEIGHT = 720;
export const HTML_PREVIEW_LENGTH_LIMIT = 200_000;
export const HTML_PREVIEW_MESSAGE_SOURCE = "ct-html-preview";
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

const HEIGHT_REPORTER = `<script>(function(){
var post=function(){var d=document;var h=Math.max(d.documentElement.scrollHeight,d.body?d.body.scrollHeight:0);parent.postMessage({source:${JSON.stringify(HTML_PREVIEW_MESSAGE_SOURCE)},height:h},'*')};
document.addEventListener('keydown',function(event){if(event.key==='Escape'){event.preventDefault();parent.postMessage({source:'ct-html-preview',action:'close'},'*')}});
window.addEventListener('message',function(event){var d=event.data;if(event.source===parent&&d&&d.source==='ct-html-preview'&&typeof d.zoom==='number'&&d.zoom>0&&d.zoom<=1){document.documentElement.style.zoom=d.zoom===1?'':String(d.zoom)}});
window.addEventListener('load',post);
document.addEventListener('DOMContentLoaded',post);
if(window.ResizeObserver){new ResizeObserver(post).observe(document.documentElement)}
})();<\/script>`;

export type SanitizedLocalHtml = { html: string; removed: number };

export function sanitizeLocalHtml(source: string): SanitizedLocalHtml {
  const parsed = document.implementation.createHTMLDocument("");
  parsed.documentElement.innerHTML = String(source || "");
  let removed = 0;
  parsed.querySelectorAll("script,noscript,iframe,object,embed,link,meta,base").forEach((node) => {
    node.remove();
    removed += 1;
  });
  parsed.querySelectorAll("form").forEach((form) => {
    form.replaceWith(...Array.from(form.childNodes));
    removed += 1;
  });
  parsed.querySelectorAll("style").forEach((style) => {
    if (/(?:@import|url\s*\(|expression\s*\()/i.test(style.textContent || "")) {
      style.remove();
      removed += 1;
    }
  });
  const safeEmbeddedMedia = /^(?:data:(?:image\/(?!svg\+xml)|audio\/|video\/)|blob:)/i;
  parsed.querySelectorAll("*").forEach((element) => {
    Array.from(element.attributes).forEach((attribute) => {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || ["href", "xlink:href", "srcdoc", "srcset", "action", "formaction", "ping", "target", "download"].includes(name)) {
        element.removeAttribute(attribute.name);
        removed += 1;
        return;
      }
      if ((name === "src" || name === "poster") && !safeEmbeddedMedia.test(attribute.value.trim())) {
        element.removeAttribute(attribute.name);
        removed += 1;
        return;
      }
      if (name === "style" && /(?:@import|url\s*\(|expression\s*\(|behavior\s*:)/i.test(attribute.value)) {
        element.removeAttribute(attribute.name);
        removed += 1;
      }
    });
  });
  const styles = Array.from(parsed.head.querySelectorAll("style"), (style) => style.outerHTML).join("");
  return { html: `${styles}${parsed.body.innerHTML}`, removed };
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

export function buildHtmlPreviewDocument(
  source: string,
  theme: ThemeVars,
  tailwindRuntime = HTML_TAILWIND_RUNTIME,
): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">
<style>
:root{--ct-bg:${theme.bg};--ct-fg:${theme.fg};--ct-accent:${theme.accent};--ct-muted-fg:${theme.muted};--ct-border:${theme.border};color-scheme:light dark}
html,body{margin:0;background:${theme.bg};color:${theme.fg};font:13px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
body{padding:12px}
a{color:${theme.accent}}
</style></head><body>${source}${tailwindRuntime ? inlineScript(tailwindRuntime) : ""}${CODETERM_HTML_RUNTIME}${HEIGHT_REPORTER}</body></html>`;
}

function PreviewFrame({
  doc,
  height,
  onHeight,
  fill,
}: {
  doc: string;
  height: number;
  onHeight: (value: number) => void;
  fill: boolean;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) {
        return;
      }
      const data = event.data as { source?: string; height?: number } | null;
      if (!data || data.source !== HTML_PREVIEW_MESSAGE_SOURCE || typeof data.height !== "number") {
        return;
      }
      onHeight(Math.min(HTML_PREVIEW_MAX_HEIGHT, Math.max(HTML_PREVIEW_MIN_HEIGHT, Math.ceil(data.height))));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onHeight]);

  return <SandboxedHtmlFrame ref={frameRef} doc={doc} title="HTML preview" testId="chat-html-preview-frame" className="block w-full border-0" style={{ height: fill ? "100%" : `${height}px`, background: "var(--ct-bg)" }} />;
}

/** The one ds-html sandbox: scripts only, an opaque origin, and the CSP carried by `doc`. */
export function SandboxedHtmlFrame({ ref, doc, title, testId, className, style }: {
  ref?: React.Ref<HTMLIFrameElement>;
  doc: string;
  title: string;
  testId: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  return <iframe ref={ref} title={title} data-testid={testId} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={doc} className={className} style={style} />;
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
  const [fileSource, setFileSource] = useState<FileSourceState>({ status: "idle", source: "", error: "" });
  const requestGeneration = useRef(0);
  const oversized = !filePath && normalizedText.length > HTML_PREVIEW_LENGTH_LIMIT;
  const [showCode, setShowCode] = useState(oversized);
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => { if (fullscreenRequest) setIsFullscreen(true); }, [fullscreenRequest]);
  const [height, setHeight] = useState(HTML_PREVIEW_MIN_HEIGHT);
  const [copied, setCopied] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const fullscreenRef = useRef<HTMLDivElement>(null);
  const dismissFullscreen = useCallback(() => setIsFullscreen(false), []);
  const theme = useMemo(() => readThemeVars(), []);
  const previewSource = useMemo(() => {
    if (!filePath) return normalizedText;
    return fileSource.status === "ready" ? sanitizeLocalHtml(fileSource.source).html : "";
  }, [filePath, fileSource, normalizedText]);
  const doc = useMemo(() => buildHtmlPreviewDocument(previewSource, theme), [previewSource, theme]);
  const lineCountValue = useMemo(() => {
    const source = fileSource.status === "ready" ? fileSource.source : normalizedText;
    return source.replace(/\n$/, "").split("\n").length;
  }, [fileSource, normalizedText]);

  const reloadFile = useCallback(async () => {
    if (!filePath) return;
    const generation = requestGeneration.current + 1;
    requestGeneration.current = generation;
    setFileSource({ status: "loading", source: "", error: "" });
    try {
      const source = await loadHtmlFile(filePath, tabId);
      if (requestGeneration.current === generation) {
        setFileSource({ status: "ready", source, error: "" });
      }
    } catch (error) {
      if (requestGeneration.current === generation) {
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
    return () => { requestGeneration.current += 1; };
  }, [filePath, reloadFile]);

  const copySource = useCallback(async (event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(normalizedText);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, [normalizedText]);

  useEffect(() => {
    setCopied(false);
  }, [normalizedText]);

  const openFullscreen = (event?: React.MouseEvent) => {
    event?.stopPropagation();
    if (event?.currentTarget instanceof HTMLElement) event.currentTarget.focus();
    setIsFullscreen(true);
    onOpen?.();
  };
  const toolbar = (fullscreen: boolean) => (
    <div className="flex select-none items-center gap-1.5 px-2 py-1.5 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
      <span className="font-medium" style={{ color: "var(--ct-fg)" }}>HTML</span>
      {filePath && <span className="rounded border border-amber-500/40 px-1 text-amber-400">Local file</span>}
      <span className="opacity-70">·</span>
      <span className="opacity-70">{lineCountValue} lines</span>
      {oversized && <span className="opacity-70">· too large to preview</span>}
      <span className="ml-auto" />
      {filePath && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            void reloadFile();
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
          style={{ color: "var(--ct-muted-fg)" }}
          title={filePath}
        >
          <RefreshCw size={12} className={fileSource.status === "loading" ? "animate-spin" : ""} />
          <span>Reload</span>
        </button>
      )}
      {!oversized && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            setShowCode((value) => !value);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
          style={{ color: "var(--ct-muted-fg)" }}
        >
          {showCode ? <Eye size={12} /> : <Code2 size={12} />}
          <span>{showCode ? "Preview" : "Code"}</span>
        </button>
      )}
      <button
        type="button"
        onClick={copySource}
        aria-label="Copy code"
        title={copied ? "Copied" : "Copy code"}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
        style={{ color: "var(--ct-muted-fg)" }}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
      <button
        type="button"
        onClick={openFullscreen}
        hidden={fullscreen || Boolean(outerFullscreen) || bare}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
        style={{ color: "var(--ct-muted-fg)", display: fullscreen || outerFullscreen || bare ? "none" : undefined }}
        title="Open in fullscreen"
      >
        <Maximize2 size={12} />
        <span>Fullscreen</span>
      </button>
    </div>
  );

  const body = (fill: boolean) => {
    if (filePath && (fileSource.status === "idle" || fileSource.status === "loading")) {
      return <div className="p-4 text-xs text-[var(--ct-muted-fg)]">Loading local HTML…</div>;
    }
    if (filePath && fileSource.status === "error") {
      if (renderError) return renderError(fileSource.error);
      return (
        <div className="border-t border-[var(--ct-border)] p-4 text-xs text-red-400" role="alert">
          {fileSource.error}
        </div>
      );
    }
    return showCode ? (
      <div className="min-h-0">
        <CodeBlock text={normalizedText} language="html" />
      </div>
    ) : (
      <PreviewFrame doc={doc} height={height} onHeight={setHeight} fill={fill} />
    );
  };

  return (
    <div ref={blockRef} className="min-w-0 w-full max-w-full" data-testid="chat-html-block">
      <FullscreenOverlay panelRef={fullscreenRef} open={isFullscreen} header={toolbar(isFullscreen)} label="Fullscreen HTML page" onClose={dismissFullscreen} returnFocusRef={blockRef}>
        <div
          className={isFullscreen ? "min-h-0 flex-1 overflow-auto" : "min-w-0 w-full max-w-full overflow-hidden rounded-md border border-[var(--ct-border)]"}
          style={{ background: "var(--ct-bg)" }}
        >
          {body(isFullscreen)}
        </div>
      </FullscreenOverlay>
    </div>
  );
}
