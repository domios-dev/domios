import { parseAttachmentMarkers, type MessageSegment, type NormalizedChatMessage } from "@codeterm/chat-core";

export function communicationAttachmentCounts(message: NormalizedChatMessage) {
  const found = new Map<string, "image" | "file">();
  const add = (kind: string, path: string) => {
    const key = path.replace(/\\/g, "/");
    found.set(key, kind === "image" ? "image" : "file");
  };
  for (const attachment of message.attachments ?? []) {
    add(attachment.mimeType.startsWith("image/") ? "image" : "file", attachment.path ?? attachment.url ?? attachment.id);
  }
  for (const attachment of parseAttachmentMarkers(message.content).attachments) add(attachment.kind, attachment.path);
  const visit = (segments: readonly MessageSegment[]) => {
    for (const segment of segments) {
      if (segment.type === "attachment") add(segment.kind, segment.path);
      else if (segment.type === "frame") visit(segment.segments ?? []);
    }
  };
  visit(message.segments ?? []);
  for (const match of message.content.matchAll(/(!?)\[[^\]]*\]\(([^)]+)\)/g)) {
    if (match[1]) add("image", match[2]);
    else if (/^(?:file:|[A-Za-z]:[\\/]|\/)/i.test(match[2])) add("file", match[2]);
  }
  let images = 0;
  for (const kind of found.values()) if (kind === "image") images++;
  return { images, files: found.size - images };
}
