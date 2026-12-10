// Mirrored by agent_claude/provider/folder_trust.rs; parity-tested on shared fixtures.

import { trimFrameEdges } from "./frameEdges";

const FRAME_GLYPHS = "│┃║╭╮╰╯┌┐└┘╔╗╚╝─━═";
const ENTER = "DQ==";
const MOVE_DOWN = "G1tC";
const MOVE_UP = "G1tB";

interface OptionRow {
  focused: boolean;
  label: string;
}

interface TrustHeader {
  start: number;
  end: number;
  question: string;
}

interface TrustChoices {
  options: OptionRow[];
  footer: number;
}

function frameContent(line: string): string {
  return trimFrameEdges(line, FRAME_GLYPHS);
}

function liveDialogRows(screen: string): string[] | null {
  const rawRows = String(screen || "").split("\n");
  const rows = rawRows.map(frameContent);
  let anchor = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (isFooter(rows[i])) { anchor = i; break; }
  }
  if (anchor < 0) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (isTrustOption(optionRow(rows[i]).label)) { anchor = i; break; }
    }
  }
  if (anchor < 0 || rawRows.slice(anchor + 1).some((row) => /^[❯>]|^[─━]{3,}$/.test(row.trim()))) return null;
  let start = 0;
  for (let i = anchor - 1; i >= 0; i--) {
    if (isFooter(rows[i])) { start = i + 1; break; }
  }
  return rows.slice(start);
}

function isPathRow(row: string): boolean {
  return /^(?:\/[^ ]|~[\/\\]|\\\\|[A-Za-z]:[\\\/])/.test(row);
}

function pointerLabel(row: string): string | null {
  const m = /^[❯>]\s+/.exec(row);
  return m ? row.slice(m[0].length) : null;
}

function stripIndex(label: string): string {
  const m = /^\d+\.\s+/.exec(label);
  return m ? label.slice(m[0].length) : label;
}

function optionRow(row: string): OptionRow {
  const pointed = pointerLabel(row);
  return { focused: pointed !== null, label: stripIndex(pointed !== null ? pointed : row) };
}

// Literals compile once; a per-call `new RegExp` recompiled on every screen parse.
const LEADING_WORD = { yes: /^yes(?:$|[, .])/i, no: /^no(?:$|[, .])/i } as const;

function leadsWith(label: string, word: keyof typeof LEADING_WORD): boolean {
  return LEADING_WORD[word].test(label);
}

// `null` when no trust dialog is shown; `[]` holds a trust dialog whose shape
// does not prove which key advances it toward trusting the folder.
export function claudeFolderTrustResponse(screen: string): string[] | null {
  const rows = liveDialogRows(screen);
  if (!rows) return null;
  const header = findTrustHeader(rows);
  if (header && rows.slice(header.end + 1).some((row) => pointerLabel(row) !== null)) {
    if (hasUntitledLeadingPath(rows, header.start)) return [];
    const choices = choiceRows(rows, header.end);
    if (choices && !hasFolderTrustAffirmative(choices.options)) return null;
    const hasPath = choices
      ? rows.slice(header.start, choices.footer + 1).some(isPathRow)
      : rows.slice(header.start).some(isPathRow);
    return (choices ? answer(choices.options, hasPath) : null) || [];
  }

  const path = rows.findIndex(isPathRow);
  if (path >= 0) {
    let trust = -1;
    for (let i = path + 1; i < rows.length; i++) {
      if (rows[i].toLowerCase().indexOf("trust") !== -1) { trust = i; break; }
    }
    if (trust < 0 || !rows.slice(trust + 1).some((row) => pointerLabel(row) !== null)) return null;
    if (rows.slice(0, path).some((row) => row.endsWith(":"))) {
      const choices = choiceRows(rows, trust);
      if (choices) return answer(choices.options, false) || [];
    }
    return [];
  }
  return null;
}

function answer(options: OptionRow[], hasPath: boolean): string[] | null {
  if (hasPath || options.length !== 2) return null;
  if (!trustChoices(options)) return null;
  if (options.filter((option) => option.focused).length !== 1) return null;
  const focused = options.findIndex((option) => option.focused);
  const yes = options.findIndex((option) => leadsWith(option.label, "yes"));
  if (focused === yes) return [ENTER];
  return [yes > focused ? MOVE_DOWN : MOVE_UP];
}

export function claudeFolderTrustPrompt(screen: string): { question: string; options: [string, string][] } | null {
  if (!mayHoldPathlessTrustPrompt(screen)) return null;
  const rows = liveDialogRows(screen);
  if (!rows) return null;
  const prompt = pathlessPrompt(rows);
  if (!prompt || prompt.hasPath) return null;
  const options = prompt.choices.options;
  if (options.length !== 2) return null;
  if (options.filter((option) => option.focused).length !== 1 || !hasFolderTrustPromptChoices(options)) return null;
  return {
    question: prompt.header.question,
    options: options.map((option, index): [string, string] => [option.label, String(index + 1)]),
  };
}

export function claudeFolderTrustHighlightedOptionIndex(screen: string): number | null {
  if (!mayHoldPathlessTrustPrompt(screen)) return null;
  const rows = liveDialogRows(screen);
  if (!rows) return null;
  const prompt = pathlessPrompt(rows);
  if (!prompt || prompt.hasPath || prompt.choices.options.length !== 2) return null;
  if (
    prompt.choices.options.filter((option) => option.focused).length !== 1
    || !hasFolderTrustPromptChoices(prompt.choices.options)
  ) return null;
  return prompt.choices.options.findIndex((option) => option.focused);
}

// A pathless prompt needs a trust question row and an enter/esc footer row, both
// substrings of the screen; without these words the full row scan is skipped.
function mayHoldPathlessTrustPrompt(screen: string): boolean {
  const lower = String(screen || "").toLowerCase();
  return lower.indexOf("trust") !== -1 && lower.indexOf("enter") !== -1 && lower.indexOf("esc") !== -1;
}

function pathlessPrompt(rows: string[]): { header: TrustHeader; choices: TrustChoices; hasPath: boolean } | null {
  const header = findTrustHeader(rows);
  if (!header || hasUntitledLeadingPath(rows, header.start)) return null;
  const choices = choiceRows(rows, header.end);
  if (!choices) return null;
  return {
    header,
    choices,
    hasPath: rows.slice(header.start, choices.footer + 1).some(isPathRow),
  };
}

function hasUntitledLeadingPath(rows: string[], headerStart: number): boolean {
  const leadingRows = rows.slice(0, headerStart);
  const path = leadingRows.findIndex(isPathRow);
  return path >= 0 && !leadingRows.slice(0, path).some((row) => row.endsWith(":"));
}

function findTrustHeader(rows: string[]): TrustHeader | null {
  for (let start = rows.length - 1; start >= 0; start--) {
    const header = trustHeader(rows, start);
    if (header) return header;
  }
  return null;
}

function trustHeader(rows: string[], start: number): TrustHeader | null {
  // A Windows drive path ("D:\repo") carries a colon but is never a dialog title.
  if (isPathRow(rows[start])) return null;
  const colon = rows[start].indexOf(":");
  if (colon < 1) return null;
  const title = rows[start].slice(0, colon).trim();
  if (!title) return null;
  let question = rows[start].slice(colon + 1).trim();
  let end = start;
  while (!isTrustQuestion(question)) {
    const next = rows[end + 1];
    if (!next || isFooter(next) || isPathRow(next) || pointerLabel(next) !== null || isTrustOption(optionRow(next).label)) {
      return null;
    }
    question += ` ${next.trim()}`;
    end++;
  }
  return { start, end, question: `${title}: ${question}`.replace(/\s+/g, " ").trim() };
}

function isTrustQuestion(question: string): boolean {
  return question.toLowerCase().indexOf("trust") !== -1 && question.indexOf("?") !== -1;
}

function isFooter(row: string): boolean {
  const footer = row.toLowerCase();
  return footer.indexOf("enter") !== -1 && footer.indexOf("esc") !== -1;
}

function choiceRows(rows: string[], trustEnd: number): TrustChoices | null {
  let footer = -1;
  for (let i = rows.length - 1; i > trustEnd; i--) {
    if (isFooter(rows[i])) { footer = i; break; }
  }
  if (footer < 0) return null;
  const start = rows.findIndex(
    (row, index) => index > trustEnd && index < footer && isTrustOption(optionRow(row).label),
  );
  if (start < 0) return null;
  const options: OptionRow[] = [];
  for (let i = start; i < footer; i++) {
    if (!rows[i]) continue;
    const option = optionRow(rows[i]);
    if (!isTrustOption(option.label)) return null;
    options.push(option);
  }
  return { options, footer };
}

function trustChoices(options: OptionRow[]): boolean {
  const no = options.findIndex((option) => leadsWith(option.label, "no"));
  return hasFolderTrustAffirmative(options)
    && no >= 0
    && options[no].label.toLowerCase().indexOf("exit") !== -1;
}

function hasFolderTrustPromptChoices(options: OptionRow[]): boolean {
  return hasFolderTrustAffirmative(options)
    && options.some((option) => leadsWith(option.label, "no"));
}

function hasFolderTrustAffirmative(options: OptionRow[]): boolean {
  const yes = options.findIndex((option) => leadsWith(option.label, "yes"));
  return yes >= 0 && /\btrust\b/i.test(options[yes].label);
}

function isTrustOption(label: string): boolean {
  return leadsWith(label, "yes") || leadsWith(label, "no");
}
