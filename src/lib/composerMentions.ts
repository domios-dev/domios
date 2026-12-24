export interface MentionScope {
  // The composer owns scope; active UI selection and machine-global defaults cannot widen it.
  tabId: string;
  peerId?: string | null;
  workspaceId: string | null;
  projectPath: string | null;
  cwd?: string | null;
  teamId: string | null;
}
export interface MentionContext { scope: MentionScope; signal: AbortSignal; onUpdate?: (rows: ComposerMention[]) => void }
export interface ComposerMention {
  id: string;
  kind?: "tab" | "task" | "plan" | "blueprint" | "file" | "action";
  icon?: "mic" | "camera" | "video";
  shortcutPrefix?: string;
  shortcutCaps?: readonly string[];
  providerId?: string | null;
  status?: string;
  label: string;
  description: string;
  insertText: string;
  group: string;
  machine?: { id: string; name: string };
  crossMachine?: boolean;
  match: number;
  exact?: boolean;
  titlePrefix?: boolean;
  titleSubstring?: boolean;
  proximity?: number;
  agentOrder?: number;
  statusOrder?: number;
}
export interface MentionSource {
  id: string;
  group: string;
  search(query: string, ctx: MentionContext): Promise<ComposerMention[]>;
}
export interface MentionQuery { start: number; end: number; partial: string }
export function activeMentionQuery(draft: string, caret = draft.length, selectionEnd = caret): MentionQuery | null {
  if (caret !== selectionEnd || caret < 0 || caret > draft.length) return null;
  const match = /(^|\s)@([\w-]*)$/.exec(draft.slice(0, caret));
  if (!match) return null;
  const tail = /^[\w-]*/.exec(draft.slice(caret))?.[0] ?? "";
  return { start: match.index + match[1].length, end: caret + tail.length, partial: match[2] };
}
export function applyComposerMention(draft: string, query: MentionQuery, mention: Pick<ComposerMention, "insertText">): string {
  return `${draft.slice(0, query.start)}${mention.insertText} ${draft.slice(query.end)}`;
}
export function mentionMatch(query: string, values: readonly string[]): number {
  const needle = query.toLowerCase();
  if (!needle) return 1;
  return Math.min(...values.map((value) => {
    const text = value.toLowerCase();
    if (text === needle) return 0;
    if (text.startsWith(needle)) return 1;
    let cursor = 0;
    for (const char of text) if (char === needle[cursor]) cursor++;
    return cursor === needle.length ? 2 : Infinity;
  }));
}
function compareMentionTitles(a: ComposerMention, b: ComposerMention): number {
  return Number(!!a.crossMachine) - Number(!!b.crossMachine)
    || Number(!!b.exact) - Number(!!a.exact)
    || Number(!!b.titlePrefix) - Number(!!a.titlePrefix)
    || Number(!!b.titleSubstring) - Number(!!a.titleSubstring);
}
export function compareMentions(a: ComposerMention, b: ComposerMention): number {
  return compareMentionTitles(a, b)
    || (a.proximity ?? 0) - (b.proximity ?? 0)
    || (a.agentOrder ?? 0) - (b.agentOrder ?? 0)
    || (a.statusOrder ?? 0) - (b.statusOrder ?? 0)
    || a.match - b.match
    || a.label.localeCompare(b.label, undefined, { numeric: true });
}
export function createMentionRegistry(sources: readonly MentionSource[], lifecycle: { subscribe?: (changed: () => void) => () => void; close?: () => void } = {}) {
  if (new Set(sources.map((source) => source.id)).size !== sources.length) throw new Error("Duplicate mention source");
  return {
    subscribe: lifecycle.subscribe,
    close: lifecycle.close,
    async search(query: string, ctx: MentionContext): Promise<ComposerMention[]> {
      ctx.signal.throwIfAborted();
      const needle = query.toLowerCase();
      const results: ComposerMention[][] = sources.map(() => []);
      const snapshot = () => results.flat().sort(compareMentionTitles);
      await Promise.all(sources.map(async (source, index) => {
        try {
          const rows = (await source.search(query, ctx)).filter((row) => Number.isFinite(row.match)).map((row) => ({
            ...row,
            titlePrefix: !!needle && row.label.toLowerCase().startsWith(needle),
            titleSubstring: !!needle && row.label.toLowerCase().includes(needle),
          })).sort(compareMentions).slice(0, 50);
          if (ctx.signal.aborted) return;
          results[index] = rows;
          if (rows.length > 0) ctx.onUpdate?.(snapshot());
        }
        catch (error) { if (ctx.signal.aborted) throw error; }
      }));
      ctx.signal.throwIfAborted();
      return snapshot();
    },
  };
}
export interface MentionDismissal { start: number; draft: string; caret: number }
export function mentionDismissed(dismissed: MentionDismissal | null, draft: string, caret: number, query: MentionQuery): boolean {
  if (!dismissed || query.start !== dismissed.start) return false;
  if (draft.length < dismissed.draft.length && caret <= dismissed.caret) return false;
  return true;
}
export const MENTION_PICKER_LAYOUT = { placement: "top-start", width: "var(--mention-picker-width)", rowHeight: 44, visibleRows: 6 } as const;
