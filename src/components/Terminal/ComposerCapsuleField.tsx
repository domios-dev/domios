import { Fragment, useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { BusyState } from "../shared/BusyState";
import { Pencil, RotateCw, TriangleAlert, X } from "lucide-react";
import { AttachmentCapsule, capsuleTitle, CapsulePreview, LocalArtifactScope, capsuleLabelParts } from "@codeterm/chat-ui";
import {
  CAPSULE_LEAD,
  CAPSULE_TRAIL,
  capsuleSegments,
  capsuleTokenTail,
  labelChars,
  typedLabel,
  type CapsuleRegistry,
  type CapsuleSpan,
  type ComposerCapsule,
} from "./composerCapsules";

import { AnchoredPopover } from "../shared/AnchoredPopover";
import { Button } from "../shared/Button";
import { ComposerDrawBubble, useFreshImageBubble } from "./ComposerDrawBubble";
import { recordMarkedPath } from "./imageEditorStore";
import { ImageMarkupDialog } from "./ImageMarkupDialog";
import { canRetryUpload, uploadCardPresence } from "./attachmentUploadModel";
import { useComposerMirror } from "./composerMirror";
import { handleCapsuleBeforeInput } from "./useComposerCapsules";
import type { ComposerUpload } from "./composerUploadModel";
import { t } from "../../i18n";

interface Hover {
  span: CapsuleSpan;
  capsule: ComposerCapsule;
  x: number;
  y: number;
}

function PaintedCapsule({ span, capsule, hovered, upload }: { span: CapsuleSpan; capsule: ComposerCapsule | null; hovered: boolean; upload?: ComposerUpload }) {
  const { name, detail } = capsuleLabelParts(typedLabel(span.label));
  return (
    <AttachmentCapsule
      inert
      attachment={{ kind: capsule?.kind ?? "file", path: capsule?.path ?? "", label: capsule?.displayName ?? span.label }}
      spanProps={{
        "data-capsule-start": span.start, "data-unknown": capsule ? undefined : "", "data-hovered": hovered || undefined,
        style: { fontSize: "inherit", lineHeight: "inherit" },
      }}
      decoration={upload ? <><span className="ct-capsule__plate" />{upload.state === "uploading"
        ? <span className="ct-capsule__icon"><BusyState inline hideLabel dotSize="small" label={t("Uploading")} /></span>
        : <TriangleAlert aria-hidden className="ct-capsule__icon" style={{ color: "var(--ct-error, #f85149)" }} />}</> : undefined}
      labelContent={<>
        {CAPSULE_LEAD}
        {/* The token keeps the textarea text's width (caret and selection stay true); the visible name is the
            same small capsule text as in a sent message. */}
        <span className="ct-capsule__fit" data-fit={capsuleTitle(capsule?.kind ?? "file", capsule?.displayName && /^[a-f\d]{16,}/i.test(name) ? capsule.displayName : name)}>{labelChars(name)}</span>
        {detail && <span className="ct-capsule__fit ct-capsule__fit--detail ct-capsule__detail" data-fit={detail}>{labelChars(detail)}</span>}
        {CAPSULE_TRAIL}
      </>}
    />
  );
}

function UploadCard({ upload, span, onRemove, onRetry }: { upload: ComposerUpload; span: CapsuleSpan; onRemove: (span: CapsuleSpan) => void; onRetry: (id: number) => void }) {
  return (
    <div
      role="status"
      aria-label={upload.state === "uploading" ? t("Uploading {name}", { name: upload.name }) : t("Failed attachment {name}", { name: upload.name })}
      className="ct-capsule-button inline-flex items-center gap-1"
      title={upload.failure?.message}
    >
      {upload.state === "uploading" ? <BusyState inline hideLabel dotSize="small" label={t("Uploading {name}", { name: upload.name })} /> : <TriangleAlert size={12} aria-hidden />}
      <span>{upload.state === "uploading" ? t("Uploading {name}", { name: upload.name }) : upload.failure?.message}</span>
      {canRetryUpload(upload) && <button type="button" aria-label={t("Retry attachment {name}", { name: upload.name })} onClick={() => onRetry(upload.id)}><RotateCw size={12} aria-hidden /></button>}
      <button type="button" aria-label={t("Remove attachment {name}", { name: upload.name })} onClick={() => onRemove(span)}><X size={12} aria-hidden /></button>
    </div>
  );
}

/**
 * The composer textarea with its capsules painted on an inert mirror; the textarea keeps
 * editing, IME and undo while its own glyphs go transparent under the mirror.
 */
export function ComposerCapsuleField({ tabId, value, registry, active, tabActive = true, textareaRef, marginPx, onRemove, onReplacePath, onRetry = () => {}, uploads = [], isComposing, children }: {
  tabId: string;
  value: string;
  registry: CapsuleRegistry;
  active: boolean;
  tabActive?: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  marginPx: number;
  onRemove: (span: CapsuleSpan) => void;
  /** Offers drawing on images; receives the capsule label, its current path and the marked copy's path. */
  onReplacePath?: (label: string, from: string, to: string) => void;
  children: ReactNode;
  uploads?: ComposerUpload[];
  onRetry?: (id: number) => void;
  isComposing?: () => boolean;
}) {
  const fieldRef = useRef<HTMLDivElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(isComposing);
  isComposingRef.current = isComposing;
  const [hover, setHover] = useState<Hover | null>(null);
  const [drawing, setDrawing] = useState<ComposerCapsule | null>(null);

  useComposerMirror(textareaRef, mirrorRef, active);

  // Shares the textarea lifecycle across expanded-editor remounts; React's onBeforeInput misses native deleteContent*.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const onBeforeInput = (event: globalThis.InputEvent) => handleCapsuleBeforeInput(el, event, Boolean(isComposingRef.current?.()));
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [textareaRef]);

  useEffect(() => {
    if (!tabActive) setHover(null);
  }, [tabActive]);

  const freshBubble = useFreshImageBubble({
    tabId,
    value,
    registry,
    active,
    tabActive,
    enabled: Boolean(onReplacePath),
    suppressed: Boolean(hover || drawing),
    mirrorRef,
  });

  const track = (event: MouseEvent<HTMLDivElement>) => {
    if (!active || !tabActive || cardRef.current?.contains(event.target as Node)) return;
    const field = fieldRef.current?.getBoundingClientRect();
    const hit = field && Array.from(mirrorRef.current?.querySelectorAll<HTMLElement>("[data-capsule-start]") ?? []).flatMap((element) =>
      Array.from(element.getClientRects()).map((rect) => ({ element, rect })),
    ).find(({ rect }) => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom);
    const start = Number(hit?.element.dataset.capsuleStart);
    const span = hit ? capsuleSegments(value, registry).find((segment) => "span" in segment && segment.span.start === start) : undefined;
    if (!field || !hit || !span || !("span" in span) || !span.capsule) {
      if (hover) setHover(null);
      return;
    }
    if (hover?.span.start === span.span.start && hover.span.label === span.span.label) return;
    setHover({ span: span.span, capsule: span.capsule, x: hit.rect.left, y: hit.rect.top });
  };

  const hoverCapsule = hover ? registry[hover.span.label] : undefined;
  const hoveredUpload = uploads.find((upload) => upload.id === hoverCapsule?.uploadId);
  const segments = active ? capsuleSegments(value, registry) : [];
  const uploadEntries = uploads.flatMap((upload) => {
    const found = capsuleSegments(value, registry).find((segment) => "span" in segment && segment.span.label === upload.label);
    return found && "span" in found ? [{ upload, span: found.span, presence: uploadCardPresence(hoveredUpload?.id === upload.id) }] : [];
  });
  return (<>
    <div ref={fieldRef} className="relative min-w-0 flex-1 self-center" onPointerMove={(event) => { if (event.pointerType === "mouse") track(event); }} onPointerUp={(event) => { if (event.pointerType === "touch") track(event); }} onPointerLeave={(event) => { if (event.pointerType === "mouse" && (!(event.relatedTarget instanceof Node) || !cardRef.current?.contains(event.relatedTarget))) setHover(null); }}>
      {children}
      {uploadEntries.map((entry) => {
        const visible = entry.presence === "hover";
        const card = <UploadCard {...entry} onRetry={onRetry} onRemove={(span) => { onRemove(span); setHover(null); }} />;
        return visible && tabActive && hover ? <AnchoredPopover key={entry.upload.id} open anchor={{ x: hover.x, y: hover.y }} floatingRef={cardRef} placement="top-start" gap={0} onClose={() => setHover(null)} style={{ overflow: "auto" }}>
          {window.matchMedia?.("(hover: none)").matches && <button type="button" aria-label="Close attachment preview" onClick={() => setHover(null)} style={{ minWidth: 44, minHeight: 44 }}><X size={18} aria-hidden /></button>}
          {card}
        </AnchoredPopover> : <div key={entry.upload.id} className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:bottom-full focus-within:z-30">{card}</div>;
      })}
      {active && (
        <div
          ref={mirrorRef}
          aria-hidden
          data-testid="composer-capsule-mirror"
          className="pointer-events-none absolute left-0 overflow-hidden"
          style={{ insetBlock: marginPx, color: "var(--ct-fg, #c9d1d9)" }}
        >
          {segments.map((segment) => ("text" in segment
            ? segment.text
            : <Fragment key={segment.span.start}>
              <PaintedCapsule span={segment.span} capsule={segment.capsule} hovered={hover?.span.start === segment.span.start} upload={uploads.find(upload => upload.id === segment.capsule?.uploadId)} />
              {capsuleTokenTail(segment.token) || null}
            </Fragment>))}
          {value.endsWith("\n") ? " " : null}
        </div>
      )}
      {active && tabActive && hover && hoverCapsule && hoverCapsule.uploadId === undefined && (
        <AnchoredPopover open anchor={{ x: hover.x, y: hover.y }} floatingRef={cardRef} placement="top-start" gap={0} onClose={() => setHover(null)} onPointerLeave={(event) => { if (event.pointerType === "mouse") setHover(null); }} style={{ overflow: "auto" }}>
          <div data-testid="composer-capsule-card">
          <LocalArtifactScope tabId={tabId}>
            <CapsulePreview
              kind={hoverCapsule.kind}
              path={hoverCapsule.path}
              label={hover.span.label}
              onClose={() => setHover(null)}
              actions={(<>
                {onReplacePath && hoverCapsule.kind === "image" && (
                  <Button size="compact" aria-label={t("Draw on {label}", { label: hover.span.label })} onClick={() => { setDrawing(hoverCapsule); setHover(null); }}>
                    <Pencil size={12} aria-hidden />Draw
                  </Button>
                )}
                <button
                  type="button"
                  aria-label={t("Remove {label}", { label: hover.span.label })}
                  title="Remove"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => { onRemove(hover.span); setHover(null); }}
                  className="ct-liquid-interactive ml-auto inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full opacity-70 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
                  style={{ color: "var(--ct-fg)" }}
                >
                  <X size={12} aria-hidden />
                </button>
              </>)}
            />
          </LocalArtifactScope>
          </div>
        </AnchoredPopover>
      )}
      {onReplacePath && (
        <ComposerDrawBubble
          tabId={tabId}
          offer={freshBubble.offer}
          fieldRef={fieldRef}
          onDraw={(capsule) => setDrawing(capsule)}
          onDismiss={freshBubble.dismiss}
          onPause={freshBubble.pause}
          onResume={freshBubble.resume}
        />
      )}
    </div>
    {drawing && onReplacePath && (
      <ImageMarkupDialog tabId={tabId} path={drawing.path} label={drawing.label} onClose={() => setDrawing(null)}
        onMarked={(path) => {
          recordMarkedPath(path);
          onReplacePath(drawing.label, drawing.path, path);
        }} />
    )}
  </>);
}
