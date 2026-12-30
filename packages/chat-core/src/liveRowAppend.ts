import type { NormalizedChatMessage } from "./types";

/** Wire shape of the host's `ChatRowAppend`: `append` extends `field` whose stored value
 *  has exactly `base_len` UTF-16 units and the live-row hash `base_hash`. */
export interface LiveRowAppend {
  id: string;
  seq: number;
  field: "content" | "tool_result";
  base_len: number;
  base_hash: string;
  append: string;
}

/** `stale` and `duplicate` were already reflected by the stored row; `mismatch` means the
 *  stored row is not the append's base and only a full row can restore it. */
type LiveRowAppendVerdict ="applied" | "duplicate" | "stale" | "mismatch";

export interface LiveRowAppendResult {
  rows: NormalizedChatMessage[];
  verdicts: LiveRowAppendVerdict[];
}

export interface LiveRowHash {
  readonly a: number;
  readonly b: number;
}

/** Remembers the hash of a field value so growth hashes only the appended text. Entries are
 *  trusted only while the stored value is equal to the remembered one. */
export type LiveRowHashCache = Map<string, { value: string; hash: LiveRowHash }>;

const EMPTY_HASH: LiveRowHash = { a: 0x811c9dc5, b: 0x7f4a7c15 };
const HASH_CACHE_LIMIT = 64;

/** The host's live-row hash: two 32-bit lanes over UTF-16 code units. */
export function extendLiveRowHash(hash: LiveRowHash, text: string, start = 0, end = text.length): LiveRowHash {
  let { a, b } = hash;
  for (let index = start; index < end; index++) {
    const unit = text.charCodeAt(index);
    a = Math.imul(a ^ unit, 0x01000193) >>> 0;
    b = Math.imul(b ^ unit, 0x9e3779b1);
    b = (b ^ (b >>> 15)) >>> 0;
  }
  return { a, b };
}

export function liveRowHashHex(hash: LiveRowHash): string {
  return hash.a.toString(16).padStart(8, "0") + hash.b.toString(16).padStart(8, "0");
}

export function liveRowHash(text: string): LiveRowHash {
  return extendLiveRowHash(EMPTY_HASH, text);
}

type AppendField = "content" | "toolResult";

function rowField(field: LiveRowAppend["field"]): AppendField {
  return field === "tool_result" ? "toolResult" : "content";
}

function remember(cache: LiveRowHashCache, key: string, value: string, hash: LiveRowHash): void {
  cache.delete(key);
  cache.set(key, { value, hash });
  if (cache.size > HASH_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

function hashOf(cache: LiveRowHashCache, key: string, value: string): LiveRowHash {
  const known = cache.get(key);
  if (known?.value === value) return known.hash;
  const hash = liveRowHash(value);
  remember(cache, key, value, hash);
  return hash;
}

/** The stored value already holds this exact append after its exact base. */
function alreadyApplied(value: string, append: LiveRowAppend): boolean {
  return value.length >= append.base_len + append.append.length
    && value.startsWith(append.append, append.base_len)
    && liveRowHashHex(extendLiveRowHash(EMPTY_HASH, value, 0, append.base_len)) === append.base_hash;
}

/** Turns appends into the complete rows they describe, in order, against `find`'s stored
 *  rows. A row is only ever extended from its exact base; anything else is reported. */
export function resolveLiveRowAppends(
  find: (id: string) => NormalizedChatMessage | undefined,
  appends: readonly LiveRowAppend[],
  cache: LiveRowHashCache = new Map(),
): LiveRowAppendResult {
  const resolved = new Map<string, NormalizedChatMessage>();
  const verdicts: LiveRowAppendVerdict[] = [];
  for (const append of appends) {
    const row = resolved.get(append.id) ?? find(append.id);
    const field = rowField(append.field);
    const value = row?.[field];
    if (row == null || typeof value !== "string") { verdicts.push("mismatch"); continue; }
    if (row.seq === append.seq) { verdicts.push("duplicate"); continue; }
    const key = `${field}\u0000${append.id}`;
    if (value.length === append.base_len) {
      const base = hashOf(cache, key, value);
      if (liveRowHashHex(base) === append.base_hash) {
        const next = value + append.append;
        remember(cache, key, next, extendLiveRowHash(base, append.append));
        resolved.set(append.id, { ...row, [field]: next, seq: append.seq });
        verdicts.push("applied");
        continue;
      }
    }
    verdicts.push(alreadyApplied(value, append) ? "stale" : "mismatch");
  }
  return { rows: [...resolved.values()], verdicts };
}
