import { formatAttachmentMarker } from "@codeterm/chat-core";
import type { ProviderDescriptor } from "../../lib/types";
import { capsuleSpans, hasCapsuleTokens, serializeCapsuleDraft, type CapsuleRegistry } from "./composerCapsules";
import { inlineReplyText, replyMarker, withInlineReply, withReplyMarker, type ComposerReply } from "./composerReply";

const utf8Encoder = new TextEncoder();

export interface ComposerDraftPayload {
  text: string;
  capsules: CapsuleRegistry;
  attachments: readonly string[];
  reply: ComposerReply | null;
  keepReplyInline?: boolean;
}

export interface AttachableDraftText {
  prose: string;
  replacementWithToken: (token: string) => string;
}

function positiveLimit(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** Resolves a provider's declared single-message UTF-8 byte ceiling; core branches on capability only. */
export function resolveProviderMaxMessageBytes(
  descriptor: ProviderDescriptor | undefined,
  launchProfile: string | null | undefined,
): number | null {
  if (!descriptor) return null;
  const profileLimit = launchProfile
    ? positiveLimit(descriptor.agent_runtime?.launchProfiles?.[launchProfile]?.maxMessageBytes)
    : null;
  if (profileLimit !== null) return profileLimit;
  const runtimeLimit = positiveLimit(descriptor.agent_runtime?.maxMessageBytes);
  if (runtimeLimit !== null) return runtimeLimit;
  return positiveLimit(descriptor.max_message_bytes);
}

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** Builds the exact outgoing message string that composer delivery sends (reply + serialized capsules + attachments). */
export function serializeComposerDraftForSize(draft: ComposerDraftPayload): string {
  const typed = serializeCapsuleDraft(draft.text.trim(), draft.capsules);
  const useInlineReply = Boolean(draft.reply && (draft.keepReplyInline || !draft.reply.path));
  const body = draft.reply
    ? (useInlineReply ? withInlineReply(inlineReplyText(draft.reply), typed) : withReplyMarker(replyMarker(draft.reply), typed))
    : typed;
  const pathLines = draft.attachments.map((path) => formatAttachmentMarker(path)).join(" ");
  return body && pathLines ? `${body} ${pathLines}` : body || pathLines;
}

export function measureComposerDraftBytes(draft: ComposerDraftPayload): number {
  return utf8ByteLength(serializeComposerDraftForSize(draft));
}

export function isComposerDraftOverLimit(draft: ComposerDraftPayload, maxBytes: number | null): boolean {
  if (maxBytes === null) return false;
  if (!draft.reply && draft.attachments.length === 0 && !hasCapsuleTokens(draft.text) && draft.text.length * 3 <= maxBytes) {
    return false;
  }
  return measureComposerDraftBytes(draft) > maxBytes;
}

/** Splits non-capsule prose out of a draft while keeping any existing capsule tokens intact in display order. */
export function extractAttachableDraftText(canonicalText: string, displayText: string): AttachableDraftText | null {
  const canonicalSpans = capsuleSpans(canonicalText);
  if (canonicalSpans.length === 0) {
    if (!canonicalText.trim()) return null;
    return {
      prose: canonicalText,
      replacementWithToken: (token) => token,
    };
  }
  const proseParts: string[] = [];
  let cursor = 0;
  for (const span of canonicalSpans) {
    const chunk = canonicalText.slice(cursor, span.start).trim();
    if (chunk) proseParts.push(chunk);
    cursor = span.end;
  }
  const tail = canonicalText.slice(cursor).trim();
  if (tail) proseParts.push(tail);
  const prose = proseParts.join("\n");
  if (!prose) return null;

  const displaySpans = capsuleSpans(displayText);
  const keptTokens = displaySpans.map((span) => displayText.slice(span.start, span.end));
  return {
    prose,
    replacementWithToken: (token) => (keptTokens.length > 0 ? `${keptTokens.join(" ")} ${token}` : token),
  };
}
