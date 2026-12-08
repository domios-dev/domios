import { useContext, useEffect, useRef, type ReactNode } from "react";
import { ComposerActionButton } from "./ComposerActionButton";
import { ComposerAttachButton } from "./ComposerAttachButton";
import { ComposerInputShell } from "./ComposerInputShell";
import { ComposerScheduleButton } from "./ComposerScheduleButton";
import { ComposerDictateButton } from "./ComposerDictateButton";
import { ComposerStopButton } from "./ComposerStopButton";
import { ComposerToolbarContext } from "./composerToolbar";
import { useAttachmentUploads } from "./useAttachmentUploads";
import { useComposerVoice } from "./voice/useComposerVoice";
import { DictationPresence } from "./voice/DictationStatus";
import type { LiveDictation } from "./voice/useLiveDictation";
import { remoteDictationUnavailable } from "../../lib/transport/dictation";
import { Button } from "../shared/Button";
import { SendIcon } from "../Icons";

export { storeBrowserFiles, useWebFileDrop } from "./composerFiles";

interface Props {
  compact?: boolean;
  expanded?: boolean;
  tabId?: string;
  onAttach: (paths: string[]) => void;
  onSend: () => void;
  onSchedule?: () => void;
  onSendWithAttachments: (paths: string[]) => void;
  onError: (msg: string) => void;
  sendDisabled: boolean;
  sendUnavailableReason?: string | null;
  hasText: boolean;
  children: ReactNode;
  cardHeader?: ReactNode;
  cardFooter?: ReactNode;
  inputOverlay?: ReactNode;
  hideActionButton?: boolean;
  canAttach?: boolean;
  uploadFiles?: (files: File[]) => Promise<void>;
  dictation?: LiveDictation;
  onOpenLiveTranscript?: () => void;
  liveTranscriptOnTap?: boolean;
  spaceArming?: boolean;
  spacePop?: boolean;
  onComposerHiddenChange?: (hidden: boolean) => void;
}

export function ComposerActions({
  compact = false,
  expanded = false,
  tabId,
  onAttach,
  onSend,
  onSchedule,
  onSendWithAttachments,
  onError,
  sendDisabled,
  sendUnavailableReason,
  hasText,
  children,
  cardHeader,
  cardFooter,
  inputOverlay,
  hideActionButton = false,
  canAttach = true,
  uploadFiles,
  dictation,
  onOpenLiveTranscript,
  liveTranscriptOnTap,
  spaceArming = false,
  spacePop = false,
  onComposerHiddenChange,
}: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const uploads = useAttachmentUploads(onAttach);
  const voiceUploads = useAttachmentUploads(onSendWithAttachments);
  const voiceUi = useComposerVoice({
    tabId,
    hasText,
    onSend,
    onAttach,
    onSendWithAttachments,
    onError,
    persistBlob: voiceUploads.store,
  });

  useEffect(() => {
    onComposerHiddenChange?.(voiceUi.composerHidden);
  }, [voiceUi.composerHidden, onComposerHiddenChange]);

  const { identity, onStop, queued, status } = useContext(ComposerToolbarContext);
  const attachButton = canAttach && !voiceUi.isPreview
    && <ComposerAttachButton uploading={uploads.busy} onClick={() => fileRef.current?.click()} />;
  const dictationActive = Boolean(dictation && dictation.phase !== "idle");
  const scheduleVisible = !dictationActive && !voiceUi.composerHidden && !voiceUi.voiceActive && Boolean(onSchedule);

  return (
    <>
      {canAttach && <input
        ref={fileRef}
        type="file"
        multiple
        className="hidden"
        data-testid="composer-attach-input"
        onChange={(e) => {
          const files = e.target.files;
          if (!files || files.length === 0) return;
          void (uploadFiles ?? uploads.addFiles)(Array.from(files)).finally(() => {
            if (fileRef.current) fileRef.current.value = "";
          });
        }}
      />}
      {uploads.status}
      {voiceUploads.status}
      <div className={expanded ? "ct-expanded-composer__actions relative flex w-full" : "relative flex w-full"}>
        <ComposerInputShell voiceUi={voiceUi} dictationPhase={dictation?.phase} header={cardHeader} footer={cardFooter} overlay={inputOverlay}
          toolbar={compact ? <div className="ct-composer-toolbar__end">
            {onStop && !hasText && <ComposerStopButton onStop={onStop} queued={queued} />}
            {!hideActionButton && <Button variant="icon" size="compact" aria-label="Send" disabled={sendDisabled || Boolean(sendUnavailableReason)}
              onClick={onSend}><SendIcon size={16} /></Button>}
          </div> : <>
            <div className="ct-composer-toolbar__start">
              {attachButton}
              {identity}
            </div>
            <div className="ct-composer-toolbar__end">
              {status && !dictationActive && <span className="ct-composer-toolbar-status">{status}</span>}
              {dictationActive && dictation
                ? <DictationPresence dictation={dictation} />
                : scheduleVisible && onSchedule && <ComposerScheduleButton onSchedule={onSchedule} />}
              {hasText && dictation && !dictationActive && !voiceUi.voiceActive && !voiceUi.isPreview && !hideActionButton
                && <ComposerDictateButton onDictate={() => { void dictation.start(); }} unavailableReason={remoteDictationUnavailable(tabId)} />}
              {!voiceUi.isPreview && !hideActionButton && (
                <ComposerActionButton
                  voiceUi={voiceUi}
                  dictation={dictation}
                  dictationUnavailableReason={dictation ? remoteDictationUnavailable(tabId) : undefined}
                  onOpenLiveTranscript={onOpenLiveTranscript}
                  liveTranscriptOnTap={liveTranscriptOnTap}
                  spaceArming={spaceArming}
                  spacePop={spacePop}
                  sendDisabled={sendDisabled}
                  sendUnavailableReason={sendUnavailableReason}
                  onSend={onSend}
                  onSchedule={onSchedule}
                />
              )}
              {/* A typed message takes Stop's place: Send is the one action that fits; Esc still stops. */}
              {onStop && !hasText && <ComposerStopButton onStop={onStop} queued={queued} />}
            </div>
          </>}>
          {children}
        </ComposerInputShell>
      </div>
    </>
  );
}
