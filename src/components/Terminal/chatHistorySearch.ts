import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { withLinkedSignal } from "../../lib/abortLink";
import { REST_READ_TIMEOUT_MS } from "../../lib/restTimeoutPolicy";

const MB = 1024 * 1024;
export const CHAT_HISTORY_PAGE_BYTES = MB;
/** Pages read back at once on the way down to newer messages. */
export const NEWER_STEP_PAGES = 8;
/** How far a step reads on without finding a single new conversation row. */
const SILENT_PAGES = 8;
const SILENT_BYTES = SILENT_PAGES * MB;
/** Initial fill stays within one 8 MB scan even when rows are sparse. */
export const INITIAL_FILL_PAGES = SILENT_PAGES;
export const INITIAL_FILL_BYTES = SILENT_BYTES;
/** The most one step reads, however thinly its rows are spread. */
const STEP_PAGES = 64;
const STEP_BYTES = STEP_PAGES * MB;

export function readChatHistoryPage<T>(lifetime: AbortSignal, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return withLinkedSignal([lifetime], async signal => {
    signal.throwIfAborted();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // Native calls can ignore cancellation, so the reader must settle independently.
      return await Promise.race([aborted, Promise.resolve().then(() => {
        signal.throwIfAborted();
        return load(signal);
      })]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }, REST_READ_TIMEOUT_MS);
}

export interface OlderChatPage {
  cursor: number;
  consumedBytes: number;
  rows: number;
  messages?: NormalizedChatMessage[];
  /** Earlier messages existed and are no longer kept anywhere. */
  olderLost?: boolean;
}

/** `beginning`: the first message is loaded; `lost`: the oldest one still kept is, earlier ones are gone; `silent`: a long
 *  stretch held nothing to show; `paused`: more is there for the next step; `stalled`: the source did not move back;
 *  `dropped`: the page no longer belongs to this chat. */
export type OlderChatStepEnd = "enough" | "beginning" | "lost" | "silent" | "paused" | "stalled" | "dropped";

/** One step into older history, the same for every provider: page by page, until `onPage` has enough rows.
 *  `onPage` gets each page as it arrives and answers how many conversation rows the step has gained. */
export async function readOlderChatStep({ before, wanted, loadPage, onPage, readerAway = () => false, maxPages = STEP_PAGES, maxBytes = STEP_BYTES }: {
  before: number;
  wanted: number;
  loadPage: (before: number) => Promise<OlderChatPage | null>;
  onPage: (page: OlderChatPage) => number;
  readerAway?: () => boolean;
  maxPages?: number;
  maxBytes?: number;
}): Promise<OlderChatStepEnd> {
  let cursor = before;
  let gained = 0;
  let pages = 0, bytes = 0, silentPages = 0, silentBytes = 0;
  for (;;) {
    const page = await loadPage(cursor);
    if (!page) return "dropped";
    if (page.cursor < 0 || page.cursor >= cursor) return "stalled";
    cursor = page.cursor;
    const total = onPage(page);
    if (cursor === 0) return page.olderLost ? "lost" : "beginning";
    if (total >= wanted) return "enough";
    silentPages = total > gained ? 0 : silentPages + 1;
    silentBytes = total > gained ? 0 : silentBytes + page.consumedBytes;
    gained = Math.max(gained, total);
    pages += 1;
    bytes += page.consumedBytes;
    if (silentPages >= SILENT_PAGES || silentBytes >= SILENT_BYTES) return "silent";
    if (pages >= maxPages || bytes >= maxBytes || readerAway()) return "paused";
  }
}
