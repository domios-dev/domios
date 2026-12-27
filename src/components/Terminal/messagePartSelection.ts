import type { ClipMessage } from "@codeterm/chat-core";
import { messageParts, type MessagePart } from "@codeterm/chat-ui";

export interface MessagePartIndex {
  readonly clips: readonly ClipMessage[];
  partsOf(clip: ClipMessage): readonly MessagePart[];
  partsFor(messageId: string): readonly MessagePart[];
  /** A whole message, or one part of it with the part's source. */
  clipFor(id: string): ClipMessage | undefined;
  previewClipFor(id: string): ClipMessage | undefined;
  messageOf(id: string): string | undefined;
  readonly order: readonly string[];
}

type PartOwner = { clip: ClipMessage; part: MessagePart };
function lookupPreviewClip(id: string, direct: (id: string) => ClipMessage | undefined,
  partsOf: (clip: ClipMessage) => readonly MessagePart[], known: ReadonlyMap<string, PartOwner>): ClipMessage | undefined {
  const clip = direct(id);
  if (clip) return clip;
  let owner = known.get(id);
  if (!owner) {
    const messageId = /^(.*):\d+-\d+$/.exec(id)?.[1];
    const message = messageId ? direct(messageId) : undefined;
    const part = message && partsOf(message).find(part => part.id === id);
    if (message && part) owner = { clip: message, part };
  }
  return owner && { ...owner.clip, source: owner.clip.source.slice(owner.part.start, owner.part.end) };
}

/** Messages are split into parts on first use, so mounting a long transcript parses only the rows it shows. */
export function indexMessageParts(clips: readonly ClipMessage[], streamingMessageId?: string | null): MessagePartIndex {
  const clipById = new Map(clips.map((clip) => [clip.id, clip]));
  const partsById = new Map<string, readonly MessagePart[]>();
  const knownParts = new Map<string, PartOwner>();
  let order: readonly string[] | null = null;
  let partOwners: Map<string, { clip: ClipMessage; part: MessagePart }> | null = null;
  const partsOf = (clip: ClipMessage) => {
    let parts = partsById.get(clip.id);
    if (!parts) {
      parts = clip.role === "assistant" && clip.id !== streamingMessageId
        ? messageParts(clip.id, clip.source)
        : [{ id: clip.id, start: 0, end: clip.source.length, renderedStart: 0, renderedEnd: clip.source.length }];
      partsById.set(clip.id, parts);
      for (const part of parts) knownParts.set(part.id, { clip, part });
    }
    return parts;
  };
  const owners = () => partOwners ??= new Map(clips.flatMap((clip) => partsOf(clip).map((part) => [part.id, { clip, part }] as const)));
  return {
    clips,
    previewClipFor: id => lookupPreviewClip(id, messageId => clipById.get(messageId), partsOf, knownParts),
    partsOf,
    partsFor: (messageId) => {
      const clip = clipById.get(messageId);
      return clip ? partsOf(clip) : [];
    },
    clipFor: (id) => {
      const clip = clipById.get(id);
      if (clip) return clip;
      const owner = owners().get(id);
      return owner && { ...owner.clip, source: owner.clip.source.slice(owner.part.start, owner.part.end) };
    },
    messageOf: (id) => clipById.has(id) ? id : owners().get(id)?.clip.id,
    get order() {
      return order ??= clips.flatMap((clip) => partsOf(clip).map((part) => part.id));
    },
  };
}

/** Lazy variant that builds ClipMessages only for rows actually queried, avoiding full-window
 *  clip/time formatting on every streamed chunk while nobody is selecting. */
export function indexLazyMessageParts<Row extends { msg: { id: string; sourceMessageId?: string } }>(
  rows: readonly Row[],
  clipRow: (row: Row) => ClipMessage,
  streamingMessageId?: string | null,
  membersOf: (row: Row) => readonly Row[] = row => [row],
): MessagePartIndex {
  let rowById: Map<string, Row> | null = null;
  const clipById = new Map<string, ClipMessage>();
  const groupRows = new Map<string, Row>();
  const groupMembers = new Map<string, readonly Row[]>();
  const wholeClips = new Map<string, ClipMessage>();
  const knownParts = new Map<string, PartOwner>();
  const partsById = new Map<string, readonly MessagePart[]>();
  let allClips: readonly ClipMessage[] | null = null;
  let order: readonly string[] | null = null;
  let partOwners: Map<string, { clip: ClipMessage; part: MessagePart }> | null = null;

  const mapById = () => {
    if (!rowById) {
      rowById = new Map();
      for (const row of rows) {
        const members = membersOf(row);
        if (members.length > 1) {
          groupRows.set(row.msg.id, row);
          groupMembers.set(row.msg.id, members);
        }
        for (const member of members) {
          rowById.set(member.msg.id, member);
          if (member.msg.sourceMessageId && !rowById.has(member.msg.sourceMessageId)) rowById.set(member.msg.sourceMessageId, member);
        }
      }
    }
    return rowById;
  };
  const rowFor = (id: string): Row | undefined => {
    const tail = rows[rows.length - 1];
    if (tail && tail.msg.id === id && membersOf(tail).length === 1) return tail;
    return mapById().get(id);
  };
  const clipForMessage = (id: string): ClipMessage | undefined => {
    const existing = clipById.get(id);
    if (existing) return existing;
    const row = rowFor(id);
    if (!row) return undefined;
    const clip = clipRow(row);
    clipById.set(id, clip);
    return clip;
  };
  const materializeClips = () => {
    if (!allClips) {
      mapById();
      allClips = rows.flatMap(row => membersOf(row)).map((row) => {
        const clip = clipRow(row);
        clipById.set(row.msg.id, clip);
        return clip;
      });
    }
    return allClips;
  };
  const partsOf = (clip: ClipMessage) => {
    let parts = partsById.get(clip.id);
    if (!parts) {
      parts = clip.role === "assistant" && clip.id !== streamingMessageId
        ? messageParts(clip.id, clip.source)
        : [{ id: clip.id, start: 0, end: clip.source.length, renderedStart: 0, renderedEnd: clip.source.length }];
      partsById.set(clip.id, parts);
      for (const part of parts) knownParts.set(part.id, { clip, part });
    }
    return parts;
  };
  const owners = () => partOwners ??= new Map(materializeClips().flatMap((clip) => partsOf(clip).map((part) => [part.id, { clip, part }] as const)));

  return {
    get clips() {
      return materializeClips();
    },
    previewClipFor: id => lookupPreviewClip(id, clipForMessage, partsOf, knownParts),
    partsOf,
    partsFor: (messageId) => {
      mapById();
      const members = groupMembers.get(messageId);
      if (members) return members.flatMap(member => partsOf(clipForMessage(member.msg.id)!));
      const clip = clipForMessage(messageId);
      return clip ? partsOf(clip) : [];
    },
    clipFor: (id) => {
      mapById();
      const group = groupRows.get(id);
      if (group) {
        let whole = wholeClips.get(id);
        if (!whole) { whole = clipRow(group); wholeClips.set(id, whole); }
        return whole;
      }
      const clip = clipForMessage(id);
      if (clip) return clip;
      const owner = owners().get(id);
      return owner && { ...owner.clip, source: owner.clip.source.slice(owner.part.start, owner.part.end) };
    },
    messageOf: (id) => rowFor(id)?.msg.id ?? owners().get(id)?.clip.id,
    get order() {
      return order ??= materializeClips().flatMap((clip) => partsOf(clip).map((part) => part.id));
    },
  };
}

export function clipsForParts(index: MessagePartIndex, ids: readonly string[]): ClipMessage[] {
  const wanted = new Set(ids);
  return index.clips.flatMap((clip) => {
    const parts = index.partsOf(clip);
    if (wanted.has(clip.id) || parts.every((part) => wanted.has(part.id))) return [clip];
    return parts.filter((part) => wanted.has(part.id)).map((part) => index.clipFor(part.id)!);
  });
}

export function partSelectionSummary(index: MessagePartIndex, ids: readonly string[]) {
  const selected = new Set(ids);
  let partial = false;
  let messages = 0;
  if (ids.length === 0) return { selected, partial, count: 0 };
  for (const clip of index.clips) {
    const parts = index.partsOf(clip);
    if (parts.every((part) => selected.has(part.id))) { selected.add(clip.id); messages++; }
    else if (parts.some((part) => selected.has(part.id))) partial = true;
  }
  return { selected, partial, count: partial ? ids.length : messages };
}
