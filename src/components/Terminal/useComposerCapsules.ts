import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type MutableRefObject, type RefObject } from "react";
import { DOMIOS_TEXT_MIME, type AttachmentKind } from "@codeterm/chat-core";
import { usePersistentDraft } from "../../lib/usePersistentDraft";
import { contextFileName, type ContextCapsule } from "./composerInsertion";
import { useComposerUploads } from "./useComposerUploads";
import { storeBlob } from "./voice/audio";
import {
  absorbAttachmentTags,
  absorbContentCapsules,
  addCapsule,
  adoptRestoredCapsules,
  capsuleArrowTarget,
  capsuleDeletionRange,
  capsulesForPaths,
  capsuleSpans,
  capsuleToken,
  countLines,
  decodeCapsuleRegistry,
  EMPTY_CAPSULES,
  encodeCapsuleRegistry,
  expandToCapsules,
  hasCapsuleTokens,
  isLongPaste,
  serializeCapsuleDraft,
  type CapsuleRegistry,
  type CapsuleSpan,
  type ComposerCapsule,
} from "./composerCapsules";

export interface InlineAttachment {
  displayName?: string;
  path: string;
  kind?: AttachmentKind;
  label?: string;
  detail?: string;
}

export type InlineAttachmentSink = ((items: InlineAttachment[]) => void) & { upload?: (blob: Blob, name: string) => Promise<string | null | undefined> };

/** Replaces a textarea range through the editing command so native undo keeps the step; falls back where the command is missing. */
export function replaceTextareaRange(el: HTMLTextAreaElement, start: number, end: number, text: string, focus = true) {
  const expected = el.value.slice(0, start) + text + el.value.slice(end);
  if (focus) el.focus({ preventScroll: true });
  el.setSelectionRange(start, end);
  try {
    if (document.activeElement === el && typeof document.execCommand === "function") document.execCommand(text ? "insertText" : "delete", false, text);
  } catch {
    // Fall through to the direct edit below.
  }
  if (el.value === expected) return;
  // The prototype setter bypasses React's value tracker so the input event reaches onChange.
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, expected);
  el.setSelectionRange(start + text.length, start + text.length);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Pads a capsule insert with spaces only where it would otherwise touch a word. */
function insertWithPadding(el: HTMLTextAreaElement, text: string, focus = true) {
  const { start, end } = expandToCapsules(el.value, el.selectionStart, el.selectionEnd);
  const before = el.value.slice(0, start);
  const after = el.value.slice(end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = /^\s/.test(after) ? "" : " ";
  replaceTextareaRange(el, start, end, `${lead}${text}${trail}`, focus);
}

const isCompositionInput = (type: string) => /composition/i.test(type);

/** Handles native beforeinput on a textarea holding capsule tokens (e.g. iOS virtual keyboards). */
export function handleCapsuleBeforeInput(el: HTMLTextAreaElement, event: globalThis.InputEvent, composing = false) {
  if (event.defaultPrevented || el.readOnly || el.disabled || event.isComposing || composing) return;
  const type = event.inputType;
  if (type === "historyUndo" || type === "historyRedo" || isCompositionInput(type)) return;
  if (!hasCapsuleTokens(el.value)) return;
  const direction = type === "deleteContentBackward" || type === "deleteWordBackward" ? "Backspace"
    : type === "deleteContentForward" || type === "deleteWordForward" ? "Delete" : null;
  if (direction) {
    const range = capsuleDeletionRange(el.value, el.selectionStart, el.selectionEnd, direction, type.includes("Word"));
    if (range && event.cancelable) {
      event.preventDefault();
      replaceTextareaRange(el, range.start, range.end, "");
    }
    return;
  }
  const { start, end } = expandToCapsules(el.value, el.selectionStart, el.selectionEnd);
  if (start !== el.selectionStart || end !== el.selectionEnd) el.setSelectionRange(start, end, el.selectionDirection ?? "none");
}

function preserveLiveUploads(
  adopted: CapsuleRegistry,
  current: CapsuleRegistry,
  isUploading: (id: number) => boolean,
): CapsuleRegistry {
  let merged: Record<string, ComposerCapsule> | null = null;
  for (const label of Object.keys(adopted)) {
    const live = current[label];
    if (live?.uploadId !== undefined && isUploading(live.uploadId)) {
      merged ??= { ...adopted };
      merged[label] = live;
    }
  }
  return merged ?? adopted;
}

export function useComposerCapsules({ tabId, textareaRef, sinkRef, onError, keepTextInline = false, focusAttachments = true }: {
  tabId: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  sinkRef?: MutableRefObject<InlineAttachmentSink | null>;
  onError: (message: string) => void;
  keepTextInline?: boolean;
  focusAttachments?: boolean;
}) {
  const [raw, setRaw, draftStatus] = usePersistentDraft(`tab-session-chat-capsules:${tabId}`);
  const [registry, setRegistry] = useState(() => decodeCapsuleRegistry(raw));
  const registryRef = useRef<CapsuleRegistry>(registry);
  const tabIdRef = useRef(tabId);
  const lastRawRef = useRef(raw);
  const ownWritesRef = useRef<string[]>([]);
  const isUploadingRef = useRef<(id: number) => boolean>(() => false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const commit = useCallback((next: CapsuleRegistry) => {
    if (next === registryRef.current) return;
    registryRef.current = next;
    setRegistry(next);
    const encoded = encodeCapsuleRegistry(next);
    if (encoded !== lastRawRef.current) {
      lastRawRef.current = encoded;
      ownWritesRef.current.push(encoded);
      if (ownWritesRef.current.length > 64) ownWritesRef.current.splice(0, ownWritesRef.current.length - 64);
    }
    setRaw(encoded);
  }, [setRaw]);

  useEffect(() => {
    if (tabIdRef.current !== tabId) {
      tabIdRef.current = tabId;
      ownWritesRef.current = [];
      lastRawRef.current = raw;
      const next = decodeCapsuleRegistry(raw);
      registryRef.current = next;
      setRegistry(next);
      return;
    }
    const ownIndex = ownWritesRef.current.indexOf(raw);
    if (ownIndex >= 0) {
      ownWritesRef.current.splice(0, ownIndex + 1);
      return;
    }
    if (raw === encodeCapsuleRegistry(registryRef.current)) {
      ownWritesRef.current = [];
      lastRawRef.current = raw;
      return;
    }
    ownWritesRef.current = [];
    lastRawRef.current = raw;
    const next = preserveLiveUploads(decodeCapsuleRegistry(raw), registryRef.current, isUploadingRef.current);
    registryRef.current = next;
    setRegistry(next);
  }, [raw, tabId]);

  const uploads = useComposerUploads({
    registry: () => registryRef.current, commit,
    draft: () => textareaRef.current?.value,
    insert: (capsule) => { const el = textareaRef.current; if (el) insertWithPadding(el, capsuleToken(capsule.label), focusAttachments); },
  });
  isUploadingRef.current = uploads.isUploading;
  const clear = () => { uploads.clear(); commit(EMPTY_CAPSULES); };

  const insert = useCallback<InlineAttachmentSink>((items) => {
    const el = textareaRef.current;
    if (!el || items.length === 0) return;
    const added = capsulesForPaths(registryRef.current, items, el.value);
    commit(added.registry);
    insertWithPadding(el, added.text, focusAttachments);
  }, [commit, focusAttachments, textareaRef]);

  const sink = useMemo(() => Object.assign(insert, { upload: uploads.add }), [insert, uploads.add]);

  useEffect(() => {
    if (!sinkRef) return;
    sinkRef.current = sink;
    return () => { if (sinkRef.current === sink) sinkRef.current = null; };
  }, [sink, sinkRef]);

  /** Context capsules land inline at the caret, or at the end when the composer is not focused. */
  const insertContext = useCallback(async (requests: ContextCapsule[]) => {
    const items: InlineAttachment[] = [];
    try {
      for (const request of requests) {
        const path = request.content !== undefined
          ? await storeBlob(new Blob([request.content], { type: "text/plain" }), contextFileName(request))
          : request.path;
        if (path?.trim()) items.push({ path, kind: request.kind, label: request.label, detail: request.detail });
      }
    } catch (error) {
      onErrorRef.current(error instanceof Error ? error.message : String(error));
    }
    const el = textareaRef.current;
    if (!el || items.length === 0) return;
    if (document.activeElement !== el) el.setSelectionRange(el.value.length, el.value.length);
    insert(items);
  }, [insert, textareaRef]);

  const storeLongText = useCallback(async (text: string, el: HTMLTextAreaElement) => {
    const lines = countLines(text);
    try {
      const path = await storeBlob(new Blob([text], { type: "text/plain" }), `pasted-text-${Date.now()}.txt`);
      if (!path.trim() || !el.isConnected || textareaRef.current !== el) return;
      const added = addCapsule(registryRef.current, { kind: "text", path, lines }, el.value);
      commit(added.registry);
      insertWithPadding(el, capsuleToken(added.capsule.label), false);
    } catch (error) {
      onErrorRef.current(error instanceof Error ? error.message : String(error));
    }
  }, [commit, textareaRef]);

  const attachTextAsFile = useCallback(async (
    prose: string,
    replacementWithToken: (token: string) => string,
    snapshotDisplay: string,
  ): Promise<boolean> => {
    const el = textareaRef.current;
    if (!el || !prose.trim()) return false;
    const lines = countLines(prose);
    try {
      const path = await storeBlob(new Blob([prose], { type: "text/plain" }), `message-${Date.now()}.txt`);
      if (!path.trim() || !el.isConnected || textareaRef.current !== el || el.value !== snapshotDisplay) return false;
      const added = addCapsule(registryRef.current, { kind: "text", path, lines }, el.value);
      commit(added.registry);
      replaceTextareaRange(el, 0, el.value.length, replacementWithToken(capsuleToken(added.capsule.label)), true);
      return true;
    } catch (error) {
      onErrorRef.current(error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [commit, textareaRef]);

  /** True when the pasted text became capsules. */
  const handlePaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>, text: string): boolean => {
    if (!text) return false;
    const el = event.currentTarget;
    const absorbed = absorbAttachmentTags(text, registryRef.current);
    if (absorbed.text !== text) {
      event.preventDefault();
      commit(absorbed.registry);
      const { start, end } = expandToCapsules(el.value, el.selectionStart, el.selectionEnd);
      replaceTextareaRange(el, start, end, absorbed.text);
      return true;
    }
    if (keepTextInline || !isLongPaste(text)) return false;
    event.preventDefault();
    void storeLongText(text, el);
    return true;
  }, [commit, storeLongText, keepTextInline]);

  const handleCopy = useCallback((event: ClipboardEvent<HTMLTextAreaElement>, cut: boolean) => {
    const el = event.currentTarget;
    const { start, end } = expandToCapsules(el.value, el.selectionStart, el.selectionEnd);
    const slice = el.value.slice(start, end);
    if (!hasCapsuleTokens(slice)) return;
    event.preventDefault();
    const portable = serializeCapsuleDraft(slice, registryRef.current);
    event.clipboardData.setData("text/plain", portable);
    event.clipboardData.setData(DOMIOS_TEXT_MIME, portable);
    if (cut) replaceTextareaRange(el, start, end, "");
  }, []);

  const snapSelection = useCallback((el: HTMLTextAreaElement) => {
    if (!hasCapsuleTokens(el.value)) return;
    const { start, end } = expandToCapsules(el.value, el.selectionStart, el.selectionEnd);
    if (start !== el.selectionStart || end !== el.selectionEnd) el.setSelectionRange(start, end, el.selectionDirection ?? "none");
  }, []);

  /** True when the key acted on a whole capsule. */
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const el = event.currentTarget;
    if (!hasCapsuleTokens(el.value)) return false;
    const { selectionStart: start, selectionEnd: end, selectionDirection } = el;
    const deleteKey = event.code === "Backspace" || event.key === "Backspace"
      ? "Backspace"
      : event.code === "Delete" || event.key === "Delete"
        ? "Delete"
        : null;
    if (deleteKey) {
      const range = capsuleDeletionRange(el.value, start, end, deleteKey, event.ctrlKey || event.altKey);
      if (!range) return false;
      event.preventDefault();
      replaceTextareaRange(el, range.start, range.end, "");
      return true;
    }
    const arrow = event.code === "ArrowLeft" || event.key === "ArrowLeft"
      ? "left"
      : event.code === "ArrowRight" || event.key === "ArrowRight"
        ? "right"
        : null;
    if (arrow && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const backward = selectionDirection === "backward";
      const focus = event.shiftKey ? (backward ? start : end) : start === end ? start : null;
      const target = focus === null ? null : capsuleArrowTarget(el.value, focus, arrow);
      if (target === null) return false;
      event.preventDefault();
      if (event.shiftKey) {
        const anchor = backward ? end : start;
        el.setSelectionRange(Math.min(anchor, target), Math.max(anchor, target), target < anchor ? "backward" : "forward");
      } else {
        el.setSelectionRange(target, target);
      }
      return true;
    }
    return false;
  }, []);

  const remove = useCallback((span: CapsuleSpan) => {
    const el = textareaRef.current;
    if (!el) return;
    const live = capsuleSpans(el.value).find((candidate) => candidate.start === span.start && candidate.label === span.label);
    if (!live) return;
    const before = el.value.slice(0, live.start);
    const spaced = el.value[live.end] === " " && (before === "" || /\s$/.test(before));
    replaceTextareaRange(el, live.start, spaced ? live.end + 1 : live.end, "");
  }, [textareaRef]);

  /** Points an image capsule at its marked copy, unless the capsule changed while the copy was made. */
  const replacePath = useCallback((label: string, from: string, to: string) => {
    const capsule = registryRef.current[label];
    if (capsule?.path === from) commit({ ...registryRef.current, [label]: { ...capsule, path: to } });
  }, [commit]);

  /** Draft text with capsules as tags: what the stash keeps, independent of this registry. */
  const toPortable = useCallback((text: string) => serializeCapsuleDraft(text, registryRef.current), []);

  const fromPortable = useCallback((text: string) => {
    const absorbed = absorbAttachmentTags(text, registryRef.current);
    commit(absorbed.registry);
    return absorbed.text;
  }, [commit]);

  const adopt = useCallback((text: string, source: CapsuleRegistry) => {
    const merged = adoptRestoredCapsules(text, source, registryRef.current);
    commit(merged.registry);
    return merged.text;
  }, [commit]);

  const adoptFromContent = useCallback((text: string) => {
    const absorbed = absorbContentCapsules(text, registryRef.current);
    commit(absorbed.registry);
    return absorbed.text;
  }, [commit]);

  return { registry, registryRef, clear, detach: () => commit(EMPTY_CAPSULES), insert, insertContext, attachTextAsFile, handlePaste, handleCopy, handleKeyDown, snapSelection, remove, replacePath, toPortable, fromPortable, adopt, adoptFromContent, uploads, draftSaveUnavailable: draftStatus.saveUnavailable };
}
