import type { ParsedPrompt } from "@codeterm/plugin-sdk";

export interface FirstRunPrompt {
  prompt: ParsedPrompt;
  focused: number;
}

const OAUTH_HEADER = "Browser didn't open? Use the URL below to sign in (c to copy)";
const OAUTH_ENTRY = "Paste code here if prompted";
const OAUTH_FOOTER = "Esc to go back";
const AUTH_QUESTIONS = ["Select login method:", OAUTH_HEADER];

export function isClaudeAuthQuestion(question: string): boolean {
  return AUTH_QUESTIONS.includes(question);
}

export function isClaudeLoginScreen(screen: string): boolean {
  return screen.split("\n").some(line => line.trim() === "Select login method:");
}

/** The live OAuth screen: its question, its one Back choice and the sign-in link. */
export function claudeOAuthScreen(screen: string): { prompt: ParsedPrompt; link: string } | null {
  const lines = screen.replace(/\r/g, "").split("\n").map(line => line.trim());
  const header = lines.indexOf(OAUTH_HEADER);
  if (header < 0) return null;
  const entry = lines.findIndex((line, index) => index > header && line.startsWith(OAUTH_ENTRY));
  if (entry < 0) return null;
  const footer = lines.findIndex((line, index) => index > entry && line === OAUTH_FOOTER);
  if (footer < 0 || lines.slice(footer + 1).some(row => /^[❯>›]/.test(row))) return null;
  const link = lines.slice(header + 1, entry).join("");
  if (!link.startsWith("https://") || !link.includes("/oauth/authorize?") || /\s/.test(link)) return null;
  return { prompt: { question: OAUTH_HEADER, options: [["Back", "1"]] }, link };
}

/** One sign-in code plus Enter, only while the OAuth screen is live. */
export function claudeTextPromptResponse(text: string, screen: string): string[] | null {
  if (!claudeOAuthScreen(screen)) return null;
  const code = String(text).trim();
  if (!code || /[\u0000-\u001f\u007f-\u009f]/.test(code)) return null;
  return [utf8Base64(code), "DQ=="];
}

function utf8Base64(text: string): string {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63]
      + (i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : "=")
      + (i + 2 < bytes.length ? alphabet[n & 63] : "=");
  }
  return out;
}

export function claudeFirstRunPrompt(screen: string): FirstRunPrompt | null {
  const oauth = claudeOAuthScreen(screen);
  if (oauth) return { prompt: oauth.prompt, focused: 0 };
  const lines = screen.replace(/\r/g, "").split("\n").map(line => line.trim());
  const theme = lines.findIndex(line => line === "Choose the text style that looks best with your terminal");
  const login = lines.findIndex(line => line === "Select login method:");
  const bypass = lines.findIndex(line => line === "WARNING: Claude Code running in Bypass Permissions mode");
  if (lines.includes("Security notes:") && lines.filter(Boolean).slice(-1)[0] === "Press Enter to continue") {
    return { prompt: { question: "Security notes:", options: [["Continue", "1"]] }, focused: 0 };
  }
  let question: string;
  let rows: string[];
  let afterRows: string[];
  if (theme >= 0 && lines[theme + 1] === "To change this later, run /theme") {
    question = lines[theme];
    let start = theme + 2;
    while (start < lines.length && !lines[start]) start++;
    let end = start;
    while (end < lines.length && lines[end] && !/^[╌─━═-]+$/.test(lines[end])) end++;
    rows = lines.slice(start, end);
    afterRows = lines.slice(end);
  } else if (login >= 0) {
    return loginPrompt(screen, login);
  } else if (bypass >= 0) {
    question = lines[bypass];
    const footer = lines.findIndex((line, index) => index > bypass && line === "Enter to confirm · Esc to cancel");
    if (footer < 2) return null;
    rows = lines.slice(bypass + 1, footer).filter(Boolean).slice(-2);
    afterRows = lines.slice(footer + 1);
  } else return null;
  if (afterRows.some(row => /^[❯>›]/.test(row))) return null;
  const focused = rows.findIndex(row => /^[❯>]/.test(row));
  if (focused < 0 || rows.filter(row => /^[❯>]/.test(row)).length !== 1) return null;
  const labels = rows.map(row => row.replace(/^[❯>]\s*/, "").replace(/^[✔✓]\s*/, "").replace(/^\d+\.\s+/, "").trim());
  if (theme >= 0 && (labels.length < 2 || labels.length > 16 || labels[0] !== "Auto (match terminal)" || labels.some(label => !label))) return null;
  if (bypass >= 0 && (labels.length !== 2 || labels[0] !== "No, exit" || labels[1] !== "Yes, I accept")) return null;
  return { prompt: { question, options: labels.map((label, index) => [label, String(index + 1)]) }, focused };
}

function loginPrompt(screen: string, heading: number): FirstRunPrompt | null {
  const lines = screen.replace(/\r/g, "").split("\n");
  const options: [string, string][] = [];
  let focused = -1;
  let labelColumn = 0;
  let end = heading + 1;
  for (; end < lines.length && end <= heading + 32; end++) {
    const raw = lines[end];
    const row = raw.trim();
    if (!row) continue;
    const match = /^(?:([❯>›])\s*)?(\d+)\.\s+(.+)$/.exec(row);
    if (match) {
      if (Number(match[2]) !== options.length + 1 || options.length === 3) return null;
      if (match[1]) {
        if (focused >= 0) return null;
        focused = options.length;
      }
      labelColumn = raw.length - raw.trimStart().length + match[0].length - match[3].length;
      options.push([match[3], match[2]]);
    } else if (options.length && raw.length - raw.trimStart().length >= labelColumn && !/^[❯>›]/.test(row)) {
      options[options.length - 1][0] += ` ${row}`;
    } else break;
  }
  if (lines.slice(end).some(row => /^[❯>›]/.test(row.trim()))) return null;
  const prefixes = ["Claude account with subscription", "Anthropic Console account", "3rd-party platform"];
  if (focused < 0 || options.length !== 3 || options.some(([label], index) => !label.startsWith(prefixes[index]))) return null;
  return { prompt: { question: "Select login method:", options }, focused };
}

export function firstRunResponse(index: number, screen: string): string[] | null {
  if (claudeOAuthScreen(screen)) return index === 0 ? ["Gw=="] : null;
  const parsed = claudeFirstRunPrompt(screen);
  if (!parsed || index < 0 || index >= parsed.prompt.options.length) return null;
  const delta = index - parsed.focused;
  return [...Array(Math.abs(delta)).fill(delta >= 0 ? "G1tC" : "G1tB"), "DQ=="];
}
