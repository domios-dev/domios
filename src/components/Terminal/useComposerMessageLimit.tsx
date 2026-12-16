import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import type { ProviderDescriptor } from "../../lib/types";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import type { CapsuleRegistry } from "./composerCapsules";
import {
  extractAttachableDraftText,
  isComposerDraftOverLimit,
  resolveProviderMaxMessageBytes,
  utf8ByteLength,
} from "./composerMessageLimit";
import { ComposerMessageLimitNotice } from "./ComposerMessageLimitNotice";
import { sameComposerReply, type ComposerReply } from "./composerReply";

interface UseComposerMessageLimitArgs {
  tabId: string;
  tabProvider: string | null;
  provider: ProviderDescriptor | undefined;
  input: string;
  displayInput: string;
  capsules: CapsuleRegistry;
  attachments: readonly string[];
  reply: ComposerReply | null;
  keepReplyInline: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  attachTextAsFile: (prose: string, replacementWithToken: (token: string) => string, snapshotDisplay: string) => Promise<boolean>;
  refocusComposer: () => void;
}

export interface ComposerMessageLimitHandle {
  maxBytes: number | null;
  overLimit: boolean;
  exceedsLimit: (composed: string) => boolean;
  revealNotice: () => void;
  notice: ReactNode;
}

export function useComposerMessageLimit({
  tabId,
  tabProvider,
  provider,
  input,
  displayInput,
  capsules,
  attachments,
  reply,
  keepReplyInline,
  textareaRef,
  attachTextAsFile,
  refocusComposer,
}: UseComposerMessageLimitArgs): ComposerMessageLimitHandle {
  const launchProfile = useMuxSelector(
    useLatestCallback((state) => {
      const value = state.tabs[tabId]?.agent_runtime_config?.launchProfile;
      return typeof value === "string" && value.length > 0 ? value : null;
    }, [tabId]),
    Object.is,
    { tabId },
  );
  const maxBytes = useMemo(
    () => resolveProviderMaxMessageBytes(provider, launchProfile),
    [provider, launchProfile],
  );
  const overLimit = useMemo(
    () => isComposerDraftOverLimit({ text: input, capsules, attachments, reply, keepReplyInline }, maxBytes),
    [input, capsules, attachments, reply, keepReplyInline, maxBytes],
  );

  const [dismissed, setDismissed] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [forcedNotice, setForcedNotice] = useState(false);
  const attachingRef = useRef(false);
  const forcedSnapshotRef = useRef<{
    input: string;
    attachmentsKey: string;
    reply: ComposerReply | null;
    capsules: CapsuleRegistry;
  } | null>(null);
  const attachmentsKey = attachments.join("\0");

  useEffect(() => {
    setDismissed(false);
    setForcedNotice(false);
    forcedSnapshotRef.current = null;
  }, [tabId]);

  useEffect(() => {
    if (!overLimit) {
      setDismissed(false);
    }
  }, [overLimit]);

  useEffect(() => {
    if (!forcedNotice) {
      forcedSnapshotRef.current = null;
      return;
    }
    const prev = forcedSnapshotRef.current;
    if (!prev) {
      forcedSnapshotRef.current = { input, attachmentsKey, reply, capsules };
      return;
    }
    if (
      prev.input !== input
      || prev.attachmentsKey !== attachmentsKey
      || !sameComposerReply(prev.reply, reply)
      || prev.capsules !== capsules
    ) {
      forcedSnapshotRef.current = null;
      setForcedNotice(false);
    }
  }, [forcedNotice, input, attachmentsKey, reply, capsules]);

  const attachable = useMemo(
    () => ((overLimit || forcedNotice) ? extractAttachableDraftText(input, displayInput) : null),
    [overLimit, forcedNotice, input, displayInput],
  );
  const canAttachAsFile = Boolean(attachable && (!tabProvider || provider?.attachments?.filePaths !== false));

  const revealNotice = useLatestCallback(() => {
    forcedSnapshotRef.current = null;
    setDismissed(false);
    setForcedNotice(true);
    refocusComposer();
  }, [refocusComposer]);

  const handleDismiss = useLatestCallback(() => {
    forcedSnapshotRef.current = null;
    setDismissed(true);
    setForcedNotice(false);
    refocusComposer();
  }, [refocusComposer]);

  const handleAttachAsFile = useLatestCallback(() => {
    if (attachingRef.current) return;
    const el = textareaRef.current;
    if (!el || !attachable) return;
    attachingRef.current = true;
    setAttaching(true);
    const snapshot = el.value;
    void attachTextAsFile(attachable.prose, attachable.replacementWithToken, snapshot)
      .then((converted) => {
        if (converted) {
          setDismissed(false);
          setForcedNotice(false);
        }
      })
      .finally(() => {
        attachingRef.current = false;
        setAttaching(false);
      });
  }, [attachable, attachTextAsFile, textareaRef]);

  const exceedsLimit = useLatestCallback(
    (composed: string) => maxBytes !== null && utf8ByteLength(composed) > maxBytes,
    [maxBytes],
  );

  const showNotice = maxBytes !== null && (overLimit || forcedNotice) && !dismissed;
  const notice = showNotice ? (
    <ComposerMessageLimitNotice
      canAttachAsFile={canAttachAsFile}
      attaching={attaching}
      onAttachAsFile={handleAttachAsFile}
      onDismiss={handleDismiss}
    />
  ) : undefined;

  return { maxBytes, overLimit, exceedsLimit, revealNotice, notice };
}
