import { ATTACHMENT_KINDS, type AttachmentKind, type ChatAttachment, type MessageSegment, type PlacedAttachmentSegment, t } from "@codeterm/chat-core";
import { Fragment, type ReactNode } from "react";
import { InlineAttachmentText } from "./AttachmentCapsule";
import { VoiceCard } from "./MarkdownBody";
import { ReplyQuote } from "./ReplyQuote";

function segmentText(segment: Exclude<MessageSegment, { type: "frame" | "attachment" }>): string {
  if (segment.type === "text") return segment.text;
  if (segment.type === "unknown_frame" && !segment.body && !segment.attrs.from) return segment.raw;
  return segment.body;
}

function pairAttachments(segments: readonly MessageSegment[], attachments: readonly ChatAttachment[]): {
  bySegment: Map<MessageSegment, ChatAttachment>;
  trailing: ChatAttachment[];
} {
  const paths = new Set(segments.flatMap((segment) => segment.type === "attachment" && segment.path ? [segment.path] : []));
  const bySegment = new Map<MessageSegment, ChatAttachment>();
  const used = new Set<number>();
  for (const segment of segments) {
    if (segment.type !== "attachment" || !segment.path) continue;
    const index = attachments.findIndex((image, i) => !used.has(i) && image.path === segment.path);
    if (index >= 0) {
      used.add(index);
      bySegment.set(segment, attachments[index]);
    }
  }
  for (let i = 0; i < attachments.length; i++) {
    if (attachments[i].path && paths.has(attachments[i].path!)) used.add(i);
  }
  for (const segment of segments) {
    if (segment.type !== "attachment" || segment.kind !== "image" || segment.reference || bySegment.has(segment)) continue;
    const index = attachments.findIndex((image, i) => !used.has(i) && !image.path);
    if (index >= 0) {
      used.add(index);
      bySegment.set(segment, attachments[index]);
    }
  }
  return { bySegment, trailing: attachments.filter((_, i) => !used.has(i)) };
}

function renderInlineGroup({
  segments,
  bySegment,
  trailing,
  renderText,
  renderInlineText,
  attachmentNames,
}: {
  segments: readonly MessageSegment[];
  bySegment: ReadonlyMap<MessageSegment, ChatAttachment>;
  trailing: readonly ChatAttachment[];
  renderText: (text: string) => ReactNode;
  renderInlineText?: (text: string) => ReactNode;
  attachmentNames?: Readonly<Record<string, string>>;
}) {
  const placed: PlacedAttachmentSegment[] = segments.flatMap((segment): PlacedAttachmentSegment[] => {
    if (segment.type === "frame") return [];
    if (segment.type !== "attachment") return [{ text: segmentText(segment) }];
    const kind: AttachmentKind = (ATTACHMENT_KINDS as readonly string[]).includes(segment.kind) ? segment.kind as AttachmentKind : "file";
    return [{ attachment: { kind, path: segment.path, label: segment.label ?? undefined }, image: bySegment.get(segment) }];
  });
  for (const image of trailing) {
    placed.push({ attachment: { kind: "image", path: image.path ?? "" }, image });
  }
  return placed.some((part) => "attachment" in part)
    ? <InlineAttachmentText segments={placed} renderText={renderInlineText} attachmentNames={attachmentNames} />
    : <>{renderText(placed.map((part) => "text" in part ? part.text : "").join(""))}</>;
}

export function EnvelopeContent({ segments, attachments = [], renderText, renderInlineText, onJumpToMessage, attachmentNames }: {
  attachmentNames?: Readonly<Record<string, string>>;
  segments: readonly MessageSegment[];
  attachments?: ChatAttachment[];
  renderText: (text: string) => ReactNode;
  renderInlineText?: (text: string) => ReactNode;
  onJumpToMessage?: (id: string) => void;
}) {
  const { bySegment, trailing } = pairAttachments(segments, attachments);
  if (segments.every((segment) => segment.type !== "frame" && (segment.type !== "attachment" || (segment.kind !== "voice" && !segment.reference)))) {
    return renderInlineGroup({ segments, bySegment, trailing, renderText, renderInlineText, attachmentNames });
  }
  const groups: MessageSegment[][] = [];
  const special = (segment: MessageSegment) => segment.type === "frame" || (segment.type === "attachment" && (segment.kind === "voice" || !!segment.reference));
  for (const segment of segments) {
    const last = groups[groups.length - 1];
    if (special(segment) || !last || special(last[0])) groups.push([segment]);
    else last.push(segment);
  }
  return <>
    {groups.map((group, index) => {
      const segment = group[0];
      if (!special(segment)) {
        return <Fragment key={index}>{renderInlineGroup({ segments: group, bySegment, trailing: [], renderText, renderInlineText, attachmentNames })}</Fragment>;
      }
      if (segment.type === "frame") return null;
      if (segment.type !== "attachment") return <span key={index}>{renderText(segmentText(segment))}</span>;
      const reference = segment.reference;
      if (reference) return <ReplyQuote key={index} label={segment.label ?? t("Quote")} excerpt={segment.excerpt ?? ""} reference={reference}
        onOpen={onJumpToMessage ? () => onJumpToMessage(reference) : undefined} />;
      if (segment.kind === "voice") return <VoiceCard key={index} v={{
        transcript: segment.status === "untranscribed" ? null : segment.body,
        note: segment.status === "untranscribed" ? segment.body : null,
        fileUrl: segment.path, fileName: segment.path.split(/[\\/]/).pop() ?? null,
      }} />;
      const kind: AttachmentKind = (ATTACHMENT_KINDS as readonly string[]).includes(segment.kind) ? segment.kind as AttachmentKind : "file";
      return <InlineAttachmentText key={index} segments={[{
        attachment: { kind, path: segment.path, label: segment.label ?? undefined },
        image: bySegment.get(segment),
      }]} attachmentNames={attachmentNames} />;
    })}
    {trailing.map((image) =>
      <InlineAttachmentText key={image.id} segments={[{ attachment: { kind: "image", path: image.path ?? "" }, image }]} attachmentNames={attachmentNames} />)}
  </>;
}
