import { useRef, useState } from "react";
import { attachmentPathName, type DsKind } from "@codeterm/chat-core";
import { Check, PanelRightOpen, RefreshCw } from "lucide-react";
import { observeBlockInteraction, useChatBlockHost, useChatBlockMessageId } from "./ChatBlockHost";
import { isMediaInspectorAvailable, openMediaInspector, type MediaInspectorTarget } from "./mediaInspector";

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const paddedSecs = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(mins).padStart(2, "0")}:${paddedSecs}` : `${mins}:${paddedSecs}`;
}

export function mediaTitle(label: string | undefined, path: string): string {
  return label?.trim() || attachmentPathName(path);
}

export function useMediaPickAction(kind: DsKind, pick: string | undefined, label: string, source?: string) {
  const host = useChatBlockHost();
  const messageId = useChatBlockMessageId();
  const [status, setStatus] = useState<"idle" | "sending" | "picked">("idle");
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const canPick = Boolean(pick && (host.pick || (host.choice && messageId) || host.askAbout));

  const triggerPick = async () => {
    if (!pick || busy.current || !canPick) return;
    busy.current = true;
    setError(null);
    setStatus("sending");
    try {
      if (host.pick) {
        await host.pick(pick, { label, source });
      } else if (host.choice && messageId) {
        await host.choice.choose(messageId, pick);
      } else if (host.askAbout) {
        host.askAbout({ title: label, text: pick });
      }
      observeBlockInteraction(host, kind, "submit");
      setStatus("picked");
    } catch (failure) {
      setStatus("idle");
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      busy.current = false;
    }
  };

  return { canPick, status, error, triggerPick };
}

export function useMediaInspectAction(kind: DsKind) {
  const host = useChatBlockHost();
  const canInspect = Boolean(host.inspectMedia) || isMediaInspectorAvailable();

  const inspect = (target: MediaInspectorTarget) => {
    if (host.inspectMedia) {
      host.inspectMedia(target);
      observeBlockInteraction(host, kind, "open");
      return;
    }
    if (openMediaInspector(target)) {
      observeBlockInteraction(host, kind, "open");
    }
  };

  return { canInspect, inspect };
}

export function MediaActionButtons({
  label,
  pick,
  pickState,
  onInspect,
  showInspect = false,
}: {
  label: string;
  pick?: string;
  pickState: ReturnType<typeof useMediaPickAction>;
  onInspect?: () => void;
  showInspect?: boolean;
}) {
  return (
    <div className="ct-media-card__actions">
      {pick && (
        <button
          type="button"
          className={`ct-media-btn${pickState.status === "picked" ? " ct-media-btn--active" : " ct-media-btn--primary"}`}
          disabled={!pickState.canPick || pickState.status === "sending"}
          aria-label={`Pick ${label}`}
          aria-pressed={pickState.status === "picked"}
          title={pick}
          onClick={() => void pickState.triggerPick()}
        >
          {pickState.status === "picked" && <Check size={12} aria-hidden />}
          <span>{pickState.status === "picked" ? "Picked" : pickState.status === "sending" ? "Picking…" : "Pick"}</span>
        </button>
      )}
      {showInspect && onInspect && (
        <button
          type="button"
          className="ct-media-btn"
          aria-label={`Inspect ${label}`}
          title="Open in side inspector"
          onClick={onInspect}
        >
          <PanelRightOpen size={12} aria-hidden />
          <span>Inspect</span>
        </button>
      )}
    </div>
  );
}

export function MediaErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="ct-media-alert">
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onRetry && (
        <button type="button" className="ct-media-btn" onClick={onRetry} aria-label="Retry loading media">
          <RefreshCw size={12} aria-hidden />
          <span>Retry</span>
        </button>
      )}
    </div>
  );
}
