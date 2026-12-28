import { attachmentPathName as fileName, t } from "@codeterm/chat-core";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Columns2, FileText, Film, FolderOpen, Link2, Maximize2, RefreshCw, Table2 } from "lucide-react";
import { ChatCardMenu, copyPlainText } from "./ChatCardMenu";
import { LocalImageGallery } from "./LocalImageGallery";
import { CanvasFileBlock } from "./blocks/CanvasFileBlock";
import { AudioBlock } from "./blocks/AudioBlock";
import { VideoBlock } from "./blocks/VideoBlock";
import { Model3dBlock } from "./blocks/Model3dBlock";
import { CompareBlock } from "./blocks/CompareBlock";
import { MediaFullscreenLightbox } from "./blocks/mediaBlockShared";
import { TableDocumentView } from "./blocks/TableDocumentView";
import { PdfDocumentBlock } from "./blocks/PdfDocumentBlock";
import { isExcelExtension, isTabularExtension, parseTableDocument } from "./blocks/tableParser";
import { FullscreenOverlay, useFullscreenViewer } from "./FullscreenOverlay";
import { HtmlPreviewBlock } from "./HtmlPreviewBlock";
import { LinkifiedText } from "./MarkdownLink";
import {
  loadLocalArtifact,
  openLocalArtifact,
  localArtifactOpeningAvailable,
  type LocalPreviewFile,
} from "./localArtifactLoader";
import type { ChatCardMenuItem } from "./blocks/ChatBlockHost";

import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { localArtifactMemory, localArtifactMemoryKey } from "./localArtifactMemory";
import { CodeBlock } from "./CodeBlock";
import { knownLanguageFromPath } from "./codeLanguage";
import { DOCUMENT_PREVIEW_HEIGHT } from "./media/mediaSizeModel";
import "./previewFrames.css";

import type { LocalArtifactDirective } from "@codeterm/chat-core";
export { parseLocalArtifactDirective } from "@codeterm/chat-core";

type LoadState =
  | { status: "loading"; file: null; error: "" }
  | { status: "ready"; file: LocalPreviewFile; error: "" }
  | { status: "error"; file: null; error: string };

const LOADING: LoadState = { status: "loading", file: null, error: "" };

function shownFile(current: LoadState, file: LocalPreviewFile | null): LoadState {
  if (!file) return current.status === "loading" ? current : LOADING;
  const same = current.status === "ready" && current.file.data === file.data && current.file.media_type === file.media_type;
  return same ? current : { status: "ready", file, error: "" };
}

function DocumentText({ path, text }: { path: string; text: string }) {
  const language = knownLanguageFromPath(path);
  if (language === "text") return <pre className="whitespace-pre-wrap break-words"><LinkifiedText text={text} /></pre>;
  return <CodeBlock text={text} language={language} maxHeight="none" wrapLines />;
}

interface LocalArtifactProps {
  directive: LocalArtifactDirective;
  renderMarkdown: (source: string) => React.ReactNode;
  renderError?: (error: string) => React.ReactNode;
  renderText?: (source: string) => React.ReactNode;
  fullscreenRequest?: number;
  onOpen?: () => void;
  /** Renders only the content, for a host that supplies its own header and actions. */
  bare?: boolean;
  onLoaded?: (file: LocalPreviewFile | null) => void;
}

function MediaFullscreenShell({
  icon,
  label,
  meta,
  path,
  fullscreenRequest,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  meta?: string;
  path: string;
  fullscreenRequest: number;
  children: (fullscreen: boolean) => React.ReactNode;
}) {
  const tabId = useLocalArtifactTabId();
  const [fullscreen, setFullscreen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setFullscreen(false), []);
  useEffect(() => {
    if (fullscreenRequest) setFullscreen(true);
  }, [fullscreenRequest]);
  return (
    <div ref={hostRef} className="min-w-0">
      <MediaFullscreenLightbox
        open={fullscreen}
        onClose={close}
        returnFocusRef={hostRef}
        icon={icon}
        label={label}
        meta={meta}
        path={path}
        tabId={tabId}
      >
        {children(fullscreen)}
      </MediaFullscreenLightbox>
    </div>
  );
}

export function LocalArtifactBlock({
  directive,
  renderMarkdown,
  renderText,
  renderError,
  fullscreenRequest = 0,
  bare = false,
  onLoaded,
  onOpen,
}: LocalArtifactProps) {
  const tabId = useLocalArtifactTabId();
  if (directive.kind === "document" && /\.pdf$/i.test(directive.path)) return <PdfDocumentBlock key={`${tabId ?? ""}\0${directive.path}`} path={directive.path} bare={bare} fullscreenRequest={fullscreenRequest} onOpen={onOpen} />;
  if (directive.kind === "image") return <LocalImageGallery directive={directive} fullscreenRequest={fullscreenRequest} onLoaded={onLoaded} bare={bare} renderError={renderError} onOpen={onOpen} />;
  if (directive.kind === "canvas") return <CanvasFileBlock src={directive.path} view={directive.view} fullscreenRequest={fullscreenRequest} onLoaded={onLoaded} onOpen={onOpen} />;
  if (directive.kind === "audio") return <AudioBlock src={directive.path} label={directive.label} meta={directive.meta} bare={bare} onOpen={onOpen} />;
  if (directive.kind === "video") {
    if (!bare && !fullscreenRequest) {
      return <VideoBlock src={directive.path} poster={directive.poster} label={directive.label} meta={directive.meta} onOpen={onOpen} />;
    }
    const label = directive.label?.trim() || fileName(directive.path);
    return (
      <MediaFullscreenShell icon={<Film size={14} />} label={label} meta={directive.meta} path={directive.path} fullscreenRequest={fullscreenRequest}>
        {(fullscreen) => (
          <VideoBlock src={directive.path} poster={directive.poster} label={directive.label} meta={directive.meta} bare={bare || fullscreen} inspector={fullscreen} onOpen={onOpen} />
        )}
      </MediaFullscreenShell>
    );
  }
  if (directive.kind === "model3d") {
    if (!bare && !fullscreenRequest) {
      return <Model3dBlock src={directive.path} poster={directive.poster} clip={directive.clip} label={directive.label} meta={directive.meta} onOpen={onOpen} />;
    }
    const label = directive.label?.trim() || fileName(directive.path);
    return (
      <MediaFullscreenShell icon={<Box size={14} />} label={label} meta={directive.meta} path={directive.path} fullscreenRequest={fullscreenRequest}>
        {(fullscreen) => (
          <Model3dBlock src={directive.path} poster={directive.poster} clip={directive.clip} label={directive.label} meta={directive.meta} bare={bare || fullscreen} inspector={fullscreen} autoMount={fullscreen} onOpen={onOpen} />
        )}
      </MediaFullscreenShell>
    );
  }
  if (directive.kind === "compare") {
    const after = directive.after ?? directive.paths?.[1] ?? directive.path;
    if (!bare && !fullscreenRequest) {
      return <CompareBlock before={directive.path} after={after} label={directive.label} meta={directive.meta} onOpen={onOpen} />;
    }
    const label = directive.label?.trim() || fileName(after);
    return (
      <MediaFullscreenShell icon={<Columns2 size={14} />} label={label} meta={directive.meta} path={after} fullscreenRequest={fullscreenRequest}>
        {(fullscreen) => (
          <CompareBlock before={directive.path} after={after} label={directive.label} meta={directive.meta} bare={bare || fullscreen} inspector={fullscreen} onOpen={onOpen} />
        )}
      </MediaFullscreenShell>
    );
  }
  if (directive.kind === "page" && !/\.(md|markdown)$/i.test(directive.path)) {
    return <HtmlPreviewBlock filePath={directive.path} bare={bare} renderError={renderError} fullscreenRequest={fullscreenRequest} onOpen={onOpen} />;
  }
  return (
    <LoadedLocalArtifact directive={directive.kind === "page" ? { ...directive, kind: "document" } : directive} renderMarkdown={renderMarkdown} renderText={renderText} renderError={renderError} fullscreenRequest={fullscreenRequest} bare={bare} onLoaded={onLoaded} onOpen={onOpen} />
  );
}

function LoadedLocalArtifact({
  directive,
  renderMarkdown,
  renderText,
  renderError,
  fullscreenRequest = 0,
  bare = false,
  onLoaded,
  onOpen,
}: LocalArtifactProps) {
  const outerFullscreen = useFullscreenViewer();
  const tabId = useLocalArtifactTabId();
  const canReveal = localArtifactOpeningAvailable(tabId);
  // A remount (the row re-entering the mounted window, a re-keyed message) shows the remembered file at once,
  // so the transcript never sees the preview collapse to a placeholder and grow back.
  const [state, setState] = useState<LoadState>(() =>
    shownFile(LOADING, localArtifactMemory.get(localArtifactMemoryKey(directive.path, directive.kind, tabId))));
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setFullscreen(false), []);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => { if (fullscreenRequest) setFullscreen(true); }, [fullscreenRequest]);
  const generation = useRef(0);
  const reading = useRef<AbortController | null>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  useEffect(() => { onLoadedRef.current?.(state.status === "ready" ? state.file : null); }, [state]);
  const name = useMemo(() => fileName(directive.path), [directive.path]);
  const reload = useCallback(async () => {
    const request = generation.current + 1;
    generation.current = request;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const key = localArtifactMemoryKey(directive.path, directive.kind, tabId);
    setState((current) => shownFile(current, localArtifactMemory.get(key)));
    try {
      const file = await loadLocalArtifact(directive.path, directive.kind, tabId, undefined, controller.signal);
      localArtifactMemory.set(key, file);
      if (generation.current === request) setState((current) => shownFile(current, file));
    } catch (error) {
      if (controller.signal.aborted) return;
      localArtifactMemory.delete(key);
      if (generation.current === request) {
        setState({
          status: "error",
          file: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }, [directive.kind, directive.path, tabId]);

  useEffect(() => {
    void reload();
    return () => {
      generation.current += 1;
      reading.current?.abort();
    };
  }, [reload]);

  const parsedTable = useMemo(
    () => (state.status === "ready" && !renderText ? parseTableDocument(directive.path, state.file.data, state.file.media_type) : null),
    [state, renderText, directive.path],
  );
  const icon = parsedTable || isTabularExtension(directive.path) ? <Table2 size={14} aria-hidden /> : <FileText size={14} aria-hidden />;
  const errorMessage = state.status === "error"
    ? isExcelExtension(directive.path) && /binary|utf-8|unavailable/i.test(state.error)
      ? t("Binary Excel workbook (.xlsx/.xls) preview is unavailable here. Reveal the file in your file manager or export as .csv/.tsv to inspect as an interactive table.")
      : state.error
    : "";

  const content = useMemo(() => <>
    {state.status === "loading" && <p>Loading…</p>}
    {state.status === "error" && <>
      {renderError ? renderError(errorMessage) : <p role="alert">{errorMessage}</p>}
      <button type="button" className="ct-media-btn" onClick={() => void reload()}>{t("Try again")}</button>
    </>}
    {state.status === "ready" && (
      parsedTable
        ? <TableDocumentView table={parsedTable} rawText={state.file.data} bare={bare} renderRaw={(raw) => <DocumentText path={directive.path} text={raw} />} />
        : state.file.media_type === "text/markdown"
          ? renderMarkdown(state.file.data)
          : renderText
            ? renderText(state.file.data)
            : <DocumentText path={directive.path} text={state.file.data} />
    )}
  </>, [state, errorMessage, parsedTable, bare, renderError, renderMarkdown, renderText, directive.path, reload]);
  const reveal = () => void openLocalArtifact(directive.path).catch((error: unknown) => setState({ status: "error", file: null, error: String(error) }));
  const docMenuItems: ChatCardMenuItem[] = [
    {
      label: t("Reveal in file manager"),
      ariaLabel: t("Reveal {name}", { name }),
      icon: <FolderOpen size={14} aria-hidden />,
      disabled: !canReveal,
      title: canReveal ? t("Reveal in file manager") : t("Revealing files is available only in the desktop app"),
      onSelect: reveal,
    },
    {
      label: t("Refresh"),
      ariaLabel: t("Reload {name}", { name }),
      icon: <RefreshCw size={14} aria-hidden />,
      onSelect: () => void reload(),
    },
    {
      label: t("Copy path"),
      icon: <Link2 size={14} aria-hidden />,
      onSelect: () => copyPlainText(directive.path),
    },
  ];
  return (
    <section ref={sectionRef}
      data-testid={`chat-ds-${directive.kind}`}
      className={`ct-preview-card${bare ? "" : " ct-doc-card my-2 overflow-hidden rounded-lg border"}`}
      style={bare ? undefined : { borderColor: "var(--ct-border)", background: "var(--ct-surface)" }}
      aria-label={t("{kind} preview: {name}", { kind: directive.kind, name })}
    >
      {!bare && <div
        className="flex items-center gap-2 border-b px-2.5 py-1.5 text-[11px]"
        style={{ borderColor: "var(--ct-border)", color: "var(--ct-muted-fg)" }}
      >
        {icon}
        <span className="min-w-0 truncate font-medium" style={{ color: "var(--ct-fg)" }} title={name}>{name}</span>
        <span className="min-w-0 flex-1 truncate opacity-60" title={directive.path}>{directive.path}</span>
        <button type="button" className="ct-media-icon-btn" hidden={Boolean(outerFullscreen)} style={{ display: outerFullscreen ? "none" : undefined }} onClick={() => { setFullscreen(true); onOpen?.(); }} aria-label={t("Fullscreen {label}", { label: name })} title="Fullscreen"><Maximize2 size={13} aria-hidden /></button>
        <ChatCardMenu label={t("Actions for {name}", { name })} items={docMenuItems} fallback />
      </div>}
      <FullscreenOverlay panelRef={fullscreenRef} open={fullscreen} label={t("Fullscreen {label}", { label: name })} onClose={close} returnFocusRef={sectionRef}
        header={fullscreen && <header className="ct-doc-card flex items-center gap-2 px-2 py-1 text-sm">
          <span className="shrink-0 opacity-75">{icon}</span>
          <span className="min-w-0 flex-1 truncate font-medium" title={directive.path}>{name}</span>
          <ChatCardMenu label={t("Actions for {name}", { name })} items={docMenuItems} fallback />
        </header>}>
        <div className={fullscreen ? "flex min-h-0 flex-1 flex-col overflow-auto p-4 text-sm" : `ct-preview-viewport text-sm${bare || Boolean(parsedTable) ? "" : " px-3 py-2"}`}
          role="region" aria-label={name} tabIndex={0}
          style={fullscreen ? undefined : { height: DOCUMENT_PREVIEW_HEIGHT }}>
          {content}
        </div>
      </FullscreenOverlay>
    </section>
  );
}
