import { useEffect, useState, type ClipboardEvent, type RefObject } from "react";
import { DOMIOS_TEXT_MIME } from "@codeterm/chat-core";
import { cleanHiddenCharacters } from "../../lib/hiddenCharacters";
import { capsuleSpans, hasCapsuleTokens, type CapsuleRegistry } from "./composerCapsules";
import { replaceTextareaRange } from "./useComposerCapsules";

/** This draft's own capsule tokens are spelled with invisible characters, so they pass through whole. */
function cleanComposerPaste(text: string, registry: CapsuleRegistry): { text: string; removed: number } {
  const own = hasCapsuleTokens(text) ? capsuleSpans(text).filter(({ label }) => registry[label]) : [];
  if (own.length === 0) return cleanHiddenCharacters(text);
  let out = "";
  let removed = 0;
  let cursor = 0;
  for (const { start, end } of [...own, { start: text.length, end: text.length }]) {
    const part = cleanHiddenCharacters(text.slice(cursor, start));
    out += part.text + text.slice(start, end);
    removed += part.removed;
    cursor = end;
  }
  return { text: out, removed };
}

export function useComposerPaste({ draft, registryRef, pasteText, pasteFiles }: {
  draft: string;
  registryRef: RefObject<CapsuleRegistry>;
  /** Mention, capsule and long-text handlers; the first that takes the paste ends it. */
  pasteText: ReadonlyArray<(event: ClipboardEvent<HTMLTextAreaElement>, text: string) => boolean>;
  pasteFiles: (event: globalThis.ClipboardEvent) => void | Promise<void>;
}) {
  const [removed, setRemoved] = useState(0);
  useEffect(() => { if (!draft) setRemoved(0); }, [draft]);

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    const el = event.currentTarget;
    const plain = cleanComposerPaste(data.getData("text/plain"), registryRef.current);
    const portable = data.getData(DOMIOS_TEXT_MIME);
    const rich = portable ? cleanComposerPaste(portable, registryRef.current) : plain;
    const dropped = Math.max(plain.removed, rich.removed);
    if (dropped) setRemoved((count) => count + dropped);
    const hasFiles = data.files?.length || Array.from(data.items ?? []).some((item) => item.kind === "file");
    if (!hasFiles && pasteText.some((paste) => paste(event, rich.text))) return;
    if (hasFiles || plain.removed) {
      event.preventDefault();
      const text = plain.text.replace(/\r\n?/g, "\n");
      if (text) replaceTextareaRange(el, el.selectionStart, el.selectionEnd, text);
    }
    void pasteFiles(event.nativeEvent);
  };

  return {
    handlePaste,
    notice: removed ? `Removed ${removed} hidden ${removed === 1 ? "character" : "characters"} from pasted text` : null,
  };
}
