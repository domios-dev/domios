import { useEffect, useRef, useState, type RefObject } from "react";
import { Image as ImageIcon, X } from "lucide-react";
import { LocalArtifactScope, useLocalImage } from "@codeterm/chat-ui";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { capsuleSpans, type CapsuleRegistry, type CapsuleSpan, type ComposerCapsule } from "./composerCapsules";
import { consumeRecentlyMarkedPath } from "./imageEditorStore";
import { PenStrokeGlyph } from "./ImageMarkupGlyphs";
import "./composerDrawBubble.css";
import { t } from "../../i18n";

export const DRAW_BUBBLE_LIFETIME_MS = 6000;

export interface FreshImageOffer {
  span: CapsuleSpan;
  capsule: ComposerCapsule;
  anchorPoint: { x: number; y: number } | null;
  valueSnapshot: string;
}

function readyImagePaths(value: string, registry: CapsuleRegistry): Map<string, string> {
  const paths = new Map<string, string>();
  for (const span of capsuleSpans(value)) {
    const capsule = registry[span.label];
    if (capsule?.kind === "image" && capsule.uploadId === undefined && capsule.path) {
      paths.set(span.label, capsule.path);
    }
  }
  return paths;
}

export function useFreshImageBubble({
  tabId,
  value,
  registry,
  active,
  tabActive = true,
  enabled,
  suppressed,
  mirrorRef,
}: {
  tabId: string;
  value: string;
  registry: CapsuleRegistry;
  active: boolean;
  tabActive?: boolean;
  enabled: boolean;
  suppressed: boolean;
  mirrorRef: RefObject<HTMLDivElement | null>;
}) {
  const seenRef = useRef<{ tabId: string; paths: Map<string, string> } | null>(null);
  if (!seenRef.current || seenRef.current.tabId !== tabId) {
    seenRef.current = { tabId, paths: readyImagePaths(value, registry) };
  }

  const [offer, setOffer] = useState<FreshImageOffer | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    setOffer(null);
    setPaused(false);
  }, [tabId]);

  useEffect(() => {
    if (suppressed && offer) setOffer(null);
  }, [suppressed, offer]);

  useEffect(() => {
    const seen = seenRef.current!.paths;
    const spans = capsuleSpans(value);
    const liveLabels = new Set(spans.map((span) => span.label));
    // Prune removed labels even while inactive (e.g. after sending empties the draft) so reused labels like image1 still trigger.
    for (const label of [...seen.keys()]) {
      if (!liveLabels.has(label)) seen.delete(label);
    }

    if (!enabled || !active || !tabActive) {
      if (offer) setOffer(null);
      return;
    }

    let newest: { span: CapsuleSpan; capsule: ComposerCapsule } | null = null;
    for (const span of spans) {
      const capsule = registry[span.label];
      if (capsule?.kind !== "image" || capsule.uploadId !== undefined || !capsule.path) continue;
      if (seen.get(span.label) === capsule.path) continue;
      seen.set(span.label, capsule.path);
      if (!consumeRecentlyMarkedPath(capsule.path)) {
        newest = { span, capsule };
      }
    }

    if (newest) {
      if (suppressed) return;
      const el = mirrorRef.current?.querySelector<HTMLElement>(`[data-capsule-start="${newest.span.start}"]`);
      const rect = el?.getClientRects?.()[0];
      const anchorPoint = rect && (rect.width > 0 || rect.height > 0)
        ? { x: rect.left, y: rect.top }
        : null;
      setPaused(false);
      setOffer({ ...newest, anchorPoint, valueSnapshot: value });
      return;
    }

    if (offer && value !== offer.valueSnapshot) {
      setOffer(null);
    }
  }, [active, enabled, mirrorRef, offer, registry, suppressed, tabActive, value]);

  useEffect(() => {
    if (!offer || paused) return;
    const timer = setTimeout(() => setOffer(null), DRAW_BUBBLE_LIFETIME_MS);
    return () => clearTimeout(timer);
  }, [offer, paused]);

  return {
    offer,
    dismiss: () => setOffer(null),
    pause: () => setPaused(true),
    resume: () => setPaused(false),
  };
}

function BubbleThumb({ path, label }: { path: string; label: string }) {
  const image = useLocalImage(path);
  if (!image.src) {
    return (
      <span className="ct-draw-bubble__thumb inline-flex items-center justify-center" aria-hidden="true">
        <ImageIcon size={13} className="opacity-55" />
      </span>
    );
  }
  return <img src={image.src} alt={label} className="ct-draw-bubble__thumb" draggable={false} />;
}

export function ComposerDrawBubble({
  tabId,
  offer,
  fieldRef,
  onDraw,
  onDismiss,
  onPause,
  onResume,
}: {
  tabId: string;
  offer: FreshImageOffer | null;
  fieldRef: RefObject<HTMLDivElement | null>;
  onDraw: (capsule: ComposerCapsule) => void;
  onDismiss: () => void;
  onPause: () => void;
  onResume: () => void;
}) {
  if (!offer) return null;
  const anchor = offer.anchorPoint ?? fieldRef;
  return (
    <AnchoredPopover
      open
      anchor={anchor}
      placement="top-start"
      gap={8}
      onClose={onDismiss}
      onPointerEnter={onPause}
      onPointerLeave={onResume}
    >
      <div
        className="ct-draw-bubble"
        data-testid="composer-draw-bubble"
        role="region"
        aria-label={t("Draw offer for {label}", { label: offer.capsule.label })}
        onFocus={onPause}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onResume();
        }}
      >
        <LocalArtifactScope tabId={tabId}>
          <BubbleThumb path={offer.capsule.path} label={offer.capsule.label} />
        </LocalArtifactScope>
        <button
          type="button"
          className="ct-draw-bubble__action"
          aria-label={t("Draw on {label}", { label: offer.capsule.label })}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            const capsule = offer.capsule;
            onDismiss();
            onDraw(capsule);
          }}
        >
          <PenStrokeGlyph size={13} />
          <span>Draw</span>
        </button>
        <button
          type="button"
          className="ct-draw-bubble__dismiss"
          aria-label="Dismiss draw offer"
          title="Dismiss"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onDismiss}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </AnchoredPopover>
  );
}
