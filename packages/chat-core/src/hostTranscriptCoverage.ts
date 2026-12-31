import type { HostTranscriptRow } from "./hostTranscript";

export interface HostPageCut {
  first: number;
  last: number;
  revision: number;
  firstOpen?: boolean;
  lastOpen?: boolean;
}

export function cutContains(cut: HostPageCut, seq: number): boolean {
  return (seq > cut.first || (seq === cut.first && !cut.firstOpen))
    && (seq < cut.last || (seq === cut.last && !cut.lastOpen));
}

export function pageCutVersion(cuts: readonly HostPageCut[], seq: number): number {
  let version = -1;
  for (const cut of cuts) if (cutContains(cut, seq)) version = Math.max(version, cut.revision);
  return version;
}

export function hostPageCut(rows: readonly HostTranscriptRow[], revision: number, direction?: "older" | "newer", edgeSeq?: number): HostPageCut | null {
  if (!rows.length) return null;
  let first = rows[0].seq, last = first;
  for (const row of rows) { first = Math.min(first, row.seq); last = Math.max(last, row.seq); }
  if (direction === "older" && edgeSeq != null && edgeSeq > last) return { first, last: edgeSeq, lastOpen: true, revision };
  if (direction === "newer" && edgeSeq != null && edgeSeq < first) return { first: edgeSeq, firstOpen: true, last, revision };
  return { first, last, revision };
}

function covers(left: HostPageCut, right: HostPageCut): boolean {
  return (left.first < right.first || (left.first === right.first && (!left.firstOpen || right.firstOpen === true)))
    && (left.last > right.last || (left.last === right.last && (!left.lastOpen || right.lastOpen === true)));
}

export function rememberHostPageCut(cuts: readonly HostPageCut[], cut: HostPageCut | null, revision: number): readonly HostPageCut[] {
  if (!cut || cut.revision <= revision || cuts.some(previous => previous.revision >= cut.revision && covers(previous, cut))) return cuts;
  return [...cuts.filter(previous => cut.revision < previous.revision || !covers(cut, previous)), cut];
}

export function pruneHostPageCuts(cuts: readonly HostPageCut[], rows: readonly HostTranscriptRow[], revision: number): readonly HostPageCut[] {
  if (!cuts.length) return cuts;
  if (!rows.length) return [];
  return cuts.filter(cut => cut.revision > revision && cut.last >= rows[0].seq && cut.first <= rows[rows.length - 1].seq);
}
