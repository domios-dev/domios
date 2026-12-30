import { OmittedImage } from "./OmittedImage";
import React from "react";
import { Download } from "lucide-react";
import { PRE_WRAP_CLASS } from "./CodeBlock";
import { useFullscreenViewer } from "./FullscreenOverlay";
import { isImageEditorAvailable, openChatImageEditor } from "./imageEditor";
import { ImageFullscreen } from "./ImageFullscreen";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { OverpaintGlyph, OverpaintTileActions } from "./OverpaintTileActions";
import { PlainOutput } from "./MarkdownBody";
import { LinkifiedText } from "./MarkdownLink";
import { dataImageSize } from "./media/dataImageSize";
import { resultImageBox } from "./media/mediaSizeModel";
import {
  type ExtractedToolImage,
  parseToolOutputImages,
} from "./toolImageOutput";
import { t, tp } from "@codeterm/chat-core";

const TAIL_PREVIEW_MAX_LINES = 12;
const TAIL_PREVIEW_MAX_COLUMNS = 640;
const TAIL_PREVIEW_EXTRA_LINES = 2;
const TAIL_PREVIEW_EXTRA_COLUMNS = 160;

interface TailPreviewSplit {
  tail: string;
  earlierLines: number;
  cutMidLine: boolean;
}

function charDisplayColumns(codePoint: number): number {
  if (codePoint === 0x0a || codePoint === 0x0d) return 0;
  return codePoint > 0x7f ? 2 : 1;
}

function prevCodePointStart(text: string, end: number): number {
  if (end <= 1) return 0;
  const low = text.charCodeAt(end - 1);
  const high = text.charCodeAt(end - 2);
  if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) {
    return end - 2;
  }
  return end - 1;
}

function isContinuationCodePoint(codePoint: number): boolean {
  return (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || codePoint === 0x200d
    || (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff);
}

function prevClusterStart(text: string, end: number): number {
  let start = prevCodePointStart(text, end);
  const initial = text.codePointAt(start) ?? 0;
  if (initial === 0x0a || initial === 0x0d) return start;
  while (start > 0) {
    const cp = text.codePointAt(start) ?? 0;
    if (isContinuationCodePoint(cp)) {
      start = prevCodePointStart(text, start);
      continue;
    }
    const before = prevCodePointStart(text, start);
    if ((text.codePointAt(before) ?? 0) === 0x200d) {
      start = before;
      continue;
    }
    break;
  }
  return start;
}

export function splitTailPreview(text: string): TailPreviewSplit | null {
  if (!text) return null;
  let contentEnd = text.length;
  while (contentEnd > 0 && (text.charCodeAt(contentEnd - 1) === 0x0a || text.charCodeAt(contentEnd - 1) === 0x0d)) {
    contentEnd -= 1;
  }
  if (contentEnd === 0) return null;

  let index = contentEnd;
  let lines = 1;
  let columns = 0;
  let splitIndex = 0;
  let exceeded = false;

  while (index > 0) {
    const start = prevClusterStart(text, index);
    if (text.charCodeAt(start) === 0x0a) {
      if (lines >= TAIL_PREVIEW_MAX_LINES) {
        splitIndex = index;
        exceeded = true;
        break;
      }
      lines += 1;
      index = start;
      continue;
    }
    const width = charDisplayColumns(text.codePointAt(start) ?? 0);
    if (columns + width > TAIL_PREVIEW_MAX_COLUMNS) {
      splitIndex = index;
      exceeded = true;
      break;
    }
    columns += width;
    index = start;
  }

  if (!exceeded || splitIndex <= 0) return null;

  if (text.charCodeAt(splitIndex - 1) !== 0x0a) {
    const nextNewline = text.indexOf("\n", splitIndex);
    if (nextNewline !== -1 && nextNewline + 1 < contentEnd) {
      splitIndex = nextNewline + 1;
    }
  }

  let prefixLines = 0;
  let prefixColumns = 0;
  let scan = splitIndex;
  while (scan > 0 && prefixLines <= TAIL_PREVIEW_EXTRA_LINES && prefixColumns <= TAIL_PREVIEW_EXTRA_COLUMNS) {
    const start = prevCodePointStart(text, scan);
    if (text.charCodeAt(start) === 0x0a) {
      prefixLines += 1;
    } else {
      prefixColumns += charDisplayColumns(text.codePointAt(start) ?? 0);
    }
    scan = start;
  }
  if (prefixLines <= TAIL_PREVIEW_EXTRA_LINES && prefixColumns <= TAIL_PREVIEW_EXTRA_COLUMNS) {
    return null;
  }

  const cutMidLine = text.charCodeAt(splitIndex - 1) !== 0x0a;
  let earlierLines = 0;
  for (let i = 0; i < splitIndex; i += 1) {
    if (text.charCodeAt(i) === 0x0a) earlierLines += 1;
  }
  const tailText = text.slice(splitIndex);
  return {
    tail: cutMidLine ? `…${tailText}` : tailText,
    earlierLines,
    cutMidLine,
  };
}

function TailFocusedOutput({ text, maxHeight }: { text: string; maxHeight: string }) {
  const fullscreen = useFullscreenViewer();
  const [showEarlier, setShowEarlier] = React.useState(false);
  const outputId = React.useId();
  const preview = React.useMemo(() => splitTailPreview(text), [text]);

  if (fullscreen || !preview) {
    return <PlainOutput text={text} maxHeight={maxHeight} />;
  }

  const toggleLabel = showEarlier
    ? t("Show last lines")
    : !preview.cutMidLine && preview.earlierLines > 0
      ? tp("Show earlier output ({count} line)", "Show earlier output ({count} lines)", preview.earlierLines)
      : t("Show earlier output");

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          data-testid="tool-output-earlier-toggle"
          aria-expanded={showEarlier}
          aria-controls={outputId}
          onClick={() => setShowEarlier((value) => !value)}
          className="inline-flex min-h-[28px] max-w-full items-center rounded-sm bg-transparent px-2 py-0.5 text-left text-xs text-[var(--ct-accent)] hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
        >
          {toggleLabel}
        </button>
      </div>
      <pre
        id={outputId}
        data-output-view={showEarlier ? "full" : "tail"}
        tabIndex={showEarlier ? 0 : undefined}
        className={`${PRE_WRAP_CLASS} m-0 rounded-md border px-2 py-1.5 font-mono text-[11px] leading-relaxed focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]`}
        style={{
          color: "var(--ct-fg)",
          background: "color-mix(in srgb, var(--ct-bg, #0d1117) 72%, black 10%)",
          borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 20%, transparent)",
          ...(showEarlier ? { maxHeight: "28rem", overflowY: "auto", overflowX: "auto" } : {}),
        }}
      >
        <LinkifiedText text={showEarlier ? text : preview.tail} />
      </pre>
    </div>
  );
}

function ToolImagePreview({ image, index }: { image: ExtractedToolImage; index: number }) {
  const tabId = useLocalArtifactTabId();
  const ext = image.mimeType.replace("image/", "") || "png";
  const [fullscreen, setFullscreen] = React.useState(false);
  const close = React.useCallback(() => setFullscreen(false), []);
  const frameRef = React.useRef<HTMLDivElement>(null);
  const name = `tool-image-${index + 1}.${ext}`;
  const box = React.useMemo(() => {
    const size = dataImageSize(image.dataUrl);
    return resultImageBox(size);
  }, [image.dataUrl]);
  const canOverpaint = isImageEditorAvailable();
  const triggerOverpaint = canOverpaint
    ? () => { openChatImageEditor({ src: image.dataUrl, label: name, tabId }); }
    : undefined;
  return (
    <div
      ref={frameRef}
      data-testid="chat-tool-image-preview"
      className="group relative rounded-md border overflow-hidden"
      style={{
        borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 20%, transparent)",
        background: "color-mix(in srgb, var(--ct-bg, #0d1117) 72%, black 10%)",
      }}
    >
      <button
        type="button"
        aria-label={t("Open tool output image {index} fullscreen", { index: index + 1 })}
        onClick={() => setFullscreen(true)}
        className="block w-full cursor-zoom-in focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ct-accent)]"
      >
        <img
          src={image.dataUrl}
          alt={`Tool output image ${index + 1}`}
          className="block max-w-full max-h-[28rem] w-auto object-contain"
          // Sized from the header, so the card does not grow when the picture decodes.
          style={{ width: box.width, aspectRatio: box.ratio ?? undefined }}
          draggable={false}
        />
      </button>
      {triggerOverpaint && (
        <OverpaintTileActions
          label={name}
          onOverpaint={triggerOverpaint}
          menuItems={[
            {
              label: t("Overpaint"),
              ariaLabel: t("Overpaint {name}", { name }),
              icon: <OverpaintGlyph size={14} />,
              onSelect: triggerOverpaint,
            },
          ]}
        />
      )}
      {fullscreen && <ImageFullscreen image={{ name, src: image.dataUrl }} anchorRef={frameRef} onClose={close} />}
      <div className="flex items-center gap-2 px-2 py-1.5">
        <a
          href={image.dataUrl}
          download={name}
          data-testid="chat-tool-image-download"
          className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded transition-colors hover:brightness-125"
          style={{
            color: "var(--ct-muted-fg)",
            background: "color-mix(in srgb, var(--ct-accent) 15%, transparent)",
          }}
        >
          <Download size={11} strokeWidth={2} />
          Save
        </a>
        <span className="text-[10px] font-mono opacity-50" style={{ color: "var(--ct-muted-fg)" }}>
          {ext.toUpperCase()}
        </span>
      </div>
    </div>
  );
}

export function ToolOutputContent({
  text,
  maxHeight = "12rem",
  focusTail = false,
}: {
  text: string;
  maxHeight?: string;
  focusTail?: boolean;
}) {
  const parsed = React.useMemo(() => parseToolOutputImages(text), [text]);
  const renderText = (value: string) =>
    focusTail ? <TailFocusedOutput text={value} maxHeight={maxHeight} /> : <PlainOutput text={value} maxHeight={maxHeight} />;
  if (parsed.images.length === 0 && !parsed.omitted?.length) {
    return renderText(text);
  }
  return (
    <div className="flex flex-col gap-2">
      {parsed.omitted?.map((bytes, index) => <OmittedImage key={`omitted-${index}`} bytes={bytes} />)}
      {parsed.images.map((image, index) => (
        <ToolImagePreview key={`${image.mimeType}-${index}`} image={image} index={index} />
      ))}
      {parsed.remainder && renderText(parsed.remainder)}
    </div>
  );
}
