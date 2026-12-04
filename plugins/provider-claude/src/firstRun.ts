import type { ParsedPrompt } from "@codeterm/plugin-sdk";

export interface FirstRunPrompt {
  prompt: ParsedPrompt;
  focused: number;
}

export function claudeFirstRunPrompt(screen: string): FirstRunPrompt | null {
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
    rows = lines.slice(theme + 2, theme + 9);
    afterRows = lines.slice(theme + 9);
  } else if (login >= 0) {
    question = lines[login];
    rows = lines.slice(login + 1, login + 4);
    afterRows = lines.slice(login + 4);
  } else if (bypass >= 0) {
    question = lines[bypass];
    const footer = lines.findIndex((line, index) => index > bypass && line === "Enter to confirm · Esc to cancel");
    if (footer < 2) return null;
    rows = lines.slice(footer - 2, footer);
    afterRows = lines.slice(footer + 1);
  } else return null;
  if (afterRows.some(row => /^[❯>›]/.test(row))) return null;
  const focused = rows.findIndex(row => /^[❯>]/.test(row));
  if (focused < 0 || rows.filter(row => /^[❯>]/.test(row)).length !== 1) return null;
  const labels = rows.map(row => row.replace(/^[❯>]\s*/, "").replace(/^✔\s*/, "").replace(/^\d+\.\s+/, "").trim());
  if (theme >= 0 && (labels.length !== 7 || labels[0] !== "Auto (match terminal)" || labels.some(label => !label))) return null;
  if (login >= 0 && (labels.length !== 3 || !labels[0].startsWith("Claude account with subscription") || !labels[1].startsWith("Anthropic Console account") || !labels[2].startsWith("3rd-party platform"))) return null;
  if (bypass >= 0 && (labels.length !== 2 || labels[0] !== "No, exit" || labels[1] !== "Yes, I accept")) return null;
  return { prompt: { question, options: labels.map((label, index) => [label, String(index + 1)]) }, focused };
}

export function firstRunResponse(index: number, screen: string): string[] | null {
  const parsed = claudeFirstRunPrompt(screen);
  if (!parsed || index < 0 || index >= parsed.prompt.options.length) return null;
  const delta = index - parsed.focused;
  return [...Array(Math.abs(delta)).fill(delta >= 0 ? "G1tC" : "G1tB"), "DQ=="];
}
