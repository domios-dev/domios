import { Heading, Image, Link, MousePointerClick, TextCursorInput, Type, type LucideIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { t } from "../../../i18n";
import { useTouchOptimizedUi } from "../../../hooks/useTouchOptimizedUi";
import { classifyComposerDevice, composerEnterIntent } from "../../Terminal/composerKeyboard";
import { beginComposition, createCompositionGate, endComposition, isImeKeyEvent } from "../../Terminal/composerComposition";
import { trapDialogTab } from "../dialogFocusTrap";
import { AttachmentChip } from "../../Terminal/ComposerBubbles";
import { ComposerActions } from "../../Terminal/ComposerActions";
import { composerAttachmentHandoff } from "../../Terminal/composerAttachmentHandoff";
import { TranscriberSetupAction } from "../../Terminal/voice/TranscriberSetupAction";
import { measureComposerAutosize } from "../../Terminal/composerAutosize";
import {
  askDialogLabel,
  askPlaceholder,
  SNIP_DIALOG_LABEL,
  SNIP_IMAGE_LABEL,
  snipPlaceholder,
  withTranscripts,
  type ElementCard,
  type ElementKind,
} from "./areaAskModel";

export { SNIP_IMAGE_LABEL };

/** What the question is about: a picked element, or a snipped area whose image chip can be removed. */
export type AskSubject =
  | { kind: "element"; card: ElementCard }
  | { kind: "area"; context: string; image: { thumbnail: string | null } | null; onRemoveImage(): void };

export interface PointAndAskProps {
  owner: string;
  subject: AskSubject;
  position: { left: number; top: number };
  sending?: boolean;
  sendDisabled?: boolean;
  placeholder?: string;
  headerNotice?: ReactNode;
  stageSelector?: string;
  canvasSelector?: string;
  onSend(comment: string): void;
  onCancel(): void;
  onError?(message: string): void;
  transcribe?(path: string): Promise<string>;
}

const KIND_ICON: Record<ElementKind, LucideIcon> = {
  link: Link,
  button: MousePointerClick,
  image: Image,
  heading: Heading,
  input: TextCursorInput,
  text: Type,
};

const ASK_EDITOR_MAX_PX = 80;
const DEFAULT_STAGE = ".ct-surface-stage";
const DEFAULT_STAGE_CANVAS = ".ct-surface-canvas";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function SubjectHeader({ subject, describedId }: { subject: AskSubject; describedId: string }) {
  if (subject.kind === "area") {
    return (
      <>
        {subject.image && <AttachmentChip path={t(SNIP_IMAGE_LABEL)} label={t(SNIP_IMAGE_LABEL)} thumbnail={subject.image.thumbnail} onRemove={subject.onRemoveImage} />}
        <span id={describedId} className="ct-surface-ask__context" title={subject.context}>{subject.context}</span>
      </>
    );
  }
  const { card } = subject;
  const Icon = KIND_ICON[card.kind];
  return (
    <span className="ct-surface-ask__chip" title={card.path || undefined} data-kind={card.kind}>
      <Icon size={12} strokeWidth={2.2} aria-hidden="true" />
      <span className="ct-surface-ask__chip-name">{card.name}</span>
    </span>
  );
}

export function PointAndAsk({
  owner,
  subject,
  position,
  sending = false,
  sendDisabled = false,
  placeholder,
  headerNotice,
  stageSelector = DEFAULT_STAGE,
  canvasSelector = DEFAULT_STAGE_CANVAS,
  onSend,
  onCancel,
  onError = () => undefined,
  transcribe = composerAttachmentHandoff.transcribeLocal,
}: PointAndAskProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState("");
  const [transcribing, setTranscribing] = useState(false);
  const [transcriptionError, setTranscriptionError] = useState<string | null>(null);
  const pathId = useId();
  const touchMode = useTouchOptimizedUi();
  const composerDevice = classifyComposerDevice({
    userAgent: navigator.userAgent, platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints, touchOptimizedUi: touchMode,
  });
  const compositionGate = useRef(createCompositionGate()).current;
  const busy = sending || transcribing;
  const hasText = draft.trim().length > 0;
  const canSubmit = !busy && !sendDisabled;
  const latest = useRef({ draft, onCancel });
  latest.current = { draft, onCancel };
  const description = subject.kind === "element" ? subject.card.path : subject.context;

  useLayoutEffect(() => {
    if (editorRef.current) measureComposerAutosize(editorRef.current, null, ASK_EDITOR_MAX_PX);
  }, [draft]);

  useEffect(() => {
    const onDocumentClick = (event: MouseEvent) => {
      const dialog = dialogRef.current;
      const target = event.target as Element | null;
      if (!dialog || !target || dialog.contains(target)) return;
      // A stage click would otherwise re-pick, interact with the host, or report a watch-only notice.
      if (target.closest?.(canvasSelector) && dialog.closest(stageSelector)?.contains(target)) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (latest.current.draft.trim()) editorRef.current?.focus({ preventScroll: true });
      else latest.current.onCancel();
    };
    document.addEventListener("click", onDocumentClick, true);
    return () => document.removeEventListener("click", onDocumentClick, true);
  }, [canvasSelector, stageSelector]);

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.shiftKey) return;
      const dialog = dialogRef.current;
      if (!dialog || dialog.contains(event.target as Node | null)) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current.onCancel();
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, []);

  const submit = () => {
    const comment = draft.trim();
    if (canSubmit && comment) onSend(comment);
  };

  const applyVoice = async (paths: string[], send: boolean) => {
    setTranscribing(true);
    setTranscriptionError(null);
    try {
      const transcripts = await Promise.all(paths.map((path) => transcribe(path)));
      const comment = withTranscripts(latest.current.draft, transcripts);
      if (!send || sendDisabled) setDraft(comment);
      else if (comment) onSend(comment);
    } catch (error) {
      setTranscriptionError(errorText(error));
    } finally {
      setTranscribing(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else {
      trapDialogTab(event, dialogRef.current);
    }
  };

  const resolvedPlaceholder =
    placeholder ?? (subject.kind === "element" ? askPlaceholder(owner) : snipPlaceholder(owner));

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label={subject.kind === "element" ? askDialogLabel(subject.card) : t(SNIP_DIALOG_LABEL)}
      aria-describedby={description ? pathId : undefined}
      aria-busy={busy || undefined}
      data-sending={busy ? "true" : undefined}
      className="ct-surface-ask"
      style={{ left: position.left, top: position.top }}
      onKeyDown={onKeyDown}
    >
      {subject.kind === "element" && description && <span id={pathId} hidden>{description}</span>}
      {headerNotice}
      <ComposerActions
        canAttach={false}
        onAttach={(paths) => void applyVoice(paths, false)}
        onSend={submit}
        onSendWithAttachments={(paths) => void applyVoice(paths, true)}
        onError={onError}
        sendDisabled={!canSubmit || !hasText}
        hasText={hasText}
        cardHeader={<SubjectHeader subject={subject} describedId={pathId} />}
      >
        <textarea
          ref={editorRef}
          autoFocus
          rows={1}
          aria-label="Your question"
          placeholder={resolvedPlaceholder}
          value={draft}
          readOnly={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (isImeKeyEvent(compositionGate, event.nativeEvent.isComposing, event.nativeEvent.keyCode)) return;
            if (composerEnterIntent(composerDevice, {
              code: event.code, key: event.key, keyCode: event.nativeEvent.keyCode,
              shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
              altKey: event.altKey, isComposing: event.nativeEvent.isComposing,
            }) !== "submit") return;
            event.preventDefault();
            submit();
          }}
          onCompositionStart={() => beginComposition(compositionGate)}
          onCompositionEnd={() => endComposition(compositionGate)}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="send"
          className="ct-surface-ask__editor block w-full min-h-5 resize-none bg-transparent py-0 pr-1 text-[14px] leading-5 outline-none placeholder:text-[var(--ct-muted-fg)]"
        />
      </ComposerActions>
      {transcriptionError && <TranscriberSetupAction reason={transcriptionError} />}
    </div>
  );
}
