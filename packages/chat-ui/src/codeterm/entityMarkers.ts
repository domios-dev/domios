import { referenceMarkers, type ReferenceMarker } from "./referenceMarkers";

/** Created things an agent can show as a card: a marker alone on its line renders the card, one in a sentence a chip. */
export const ENTITY_KINDS = ["team", "plan", "workspace", "app"] as const;
export type EntityKind = typeof ENTITY_KINDS[number];
export type EntityDisplay = "card" | "chip";

export interface EntityRef { kind: EntityKind; id: string; peer?: string }
export interface EntityMarker extends EntityRef { start: number; end: number; text: string; display: EntityDisplay }

export type EntitySegment = { kind: "text"; value: string } | { kind: "entity"; marker: EntityMarker };

export function isEntityKind(kind: string): kind is EntityKind {
  return (ENTITY_KINDS as readonly string[]).includes(kind);
}

/** True when only spaces or tabs share the marker's line. */
export function standsAlone(text: string, start: number, end: number): boolean {
  const before = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  const lineEnd = text.indexOf("\n", end);
  const after = text.slice(end, lineEnd === -1 ? text.length : lineEnd);
  return !before.trim() && !after.trim();
}

function entityMarker(marker: ReferenceMarker, text: string): EntityMarker | null {
  if (!isEntityKind(marker.kind)) return null;
  return {
    kind: marker.kind, id: marker.id, ...(marker.peer ? { peer: marker.peer } : {}),
    start: marker.start, end: marker.end, text: marker.text,
    display: standsAlone(text, marker.start, marker.end) ? "card" : "chip",
  };
}

/** Local plan chips keep the plan-reference path; every other entity marker, every plan card and every peer plan is split out. */
export function splitEntityMarkers(text: string): EntitySegment[] {
  const segments: EntitySegment[] = [];
  let cursor = 0;
  for (const found of referenceMarkers(text)) {
    const marker = entityMarker(found, text);
    if (!marker || (marker.kind === "plan" && marker.display === "chip" && !marker.peer)) continue;
    if (marker.start > cursor) segments.push({ kind: "text", value: text.slice(cursor, marker.start) });
    segments.push({ kind: "entity", marker });
    cursor = marker.end;
  }
  if (cursor < text.length || !segments.length) segments.push({ kind: "text", value: text.slice(cursor) });
  return segments;
}

export function hasEntityMarkers(text: string): boolean {
  return splitEntityMarkers(text).some((segment) => segment.kind === "entity");
}

export function entityKey(ref: EntityRef): string {
  return JSON.stringify([ref.kind, ref.id, ref.peer ?? ""]);
}

export function decodeEntityKey(key: string): EntityRef | null {
  try {
    const [kind, id, peer] = JSON.parse(key) as unknown[];
    if (typeof kind !== "string" || !isEntityKind(kind) || typeof id !== "string" || !id || typeof peer !== "string") return null;
    return { kind, id, ...(peer ? { peer } : {}) };
  } catch {
    return null;
  }
}
