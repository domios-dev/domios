import { firstRunResponse, isClaudeLoginScreen } from "./firstRun";
import type { ParsedPrompt } from "@codeterm/plugin-sdk";
import { claudeFolderTrustHighlightedOptionIndex } from "./folderTrust";
import { claudeExternalImportsPrompt } from "./externalImports";

const WIZARD_SUBMIT_VALUE = 9000;
const WIZARD_MULTI_MASK_BASE = 10000;

interface ParsedOptionState {
  label: string;
  value: string;
  highlighted: boolean;
  selected: boolean;
  line: number;
}

export function parseClaudeWizardPrompt(text: string): ParsedPrompt | null {
  const raw = String(text || "");
  if (raw.indexOf("Submit") === -1 || raw.indexOf("Enter to select") === -1) return null;
  const tabLine = findWizardTabLine(raw);
  if (!tabLine) return null;
  const sections = parseWizardSections(tabLine);
  if (sections.length < 2) return null;

  const body = wizardBody(raw, tabLine);
  const options = parseWizardScreenOptions(body);
  if (options.length < 2) return null;
  const question = parseWizardQuestion(body) || "Choose an option";
  const multiSelect = options.some((opt) => opt.selected) || /\[[ xX]\]|☐|☑|☒/.test(body);

  return {
    question,
    options: options.map((opt) => [opt.label, opt.value]),
    sections,
    multiSelect,
    submitAvailable: tabLine.indexOf("Submit") !== -1,
    selectedValues: options.filter((opt) => opt.selected).map((opt) => opt.value),
  };
}

export function findWizardTabLine(text: string): string | null {
  const lines = String(text || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.indexOf("Submit") !== -1 && (line.indexOf("☐") !== -1 || line.indexOf("✔") !== -1)) {
      return line;
    }
  }
  const m = /←[\s\S]{0,160}Submit\s*→/.exec(text);
  return m ? m[0] : null;
}

export function parseWizardSections(tabLine: string): Array<{ label: string; active?: boolean; completed?: boolean }> {
  const sections: Array<{ label: string; active?: boolean; completed?: boolean }> = [];
  const re = /([☐☑☒✔])\s*([^☐☑☒✔←→]+?)(?=[☐☑☒✔]|→|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tabLine)) !== null) {
    const label = m[2].trim();
    if (!label || /^submit$/i.test(label)) continue;
    sections.push({
      label,
      completed: m[1] === "✔" || m[1] === "☑" || m[1] === "☒",
    });
  }
  const active = sections.findIndex((s) => !s.completed);
  if (active >= 0) sections[active].active = true;
  return sections;
}

export function wizardBody(text: string, knownTabLine?: string): string {
  const tabLine = knownTabLine || findWizardTabLine(text);
  if (!tabLine) return text;
  return text.slice(text.indexOf(tabLine) + tabLine.length);
}

export function parseWizardQuestion(body: string): string {
  const optionStart = /^(?:\s*[❯>]\s*)?(?:\[[ xX]\]|☐|☑|☒|✔|\d+\.)/gm.exec(body)?.index;
  const beforeOptions = optionStart === undefined ? body : body.slice(0, optionStart);
  return beforeOptions
    .replace(/^[\s←→☐☑☒✔A-Za-z]*Submit\s*→?/, "")
    .replace(/─+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseWizardOptions(body: string): ParsedOptionState[] {
  const checkboxes = parseCheckboxOptions(body);
  if (checkboxes.length >= 2) return checkboxes;
  return parseNumberedOptions(body);
}

function parseWizardScreenOptions(body: string): ParsedOptionState[] {
  const options = [...parseCheckboxOptions(body), ...parseNumberedOptions(body)];
  options.sort((left, right) => left.line - right.line);
  return options;
}

export function parseNumberedOptions(text: string): ParsedOptionState[] {
  const options: ParsedOptionState[] = [];
  const re = /^\s*[❯>]?\s*(\d+)\.[ ]+([^\r\n]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const label = cleanOptionLabel(m[2]);
    if (!label) continue;
    options.push({
      label,
      value: m[1],
      highlighted: leadingMenuCursor(m[0]),
      selected: false,
      line: text.slice(0, m.index).split("\n").length - 1,
    });
  }
  return options;
}

export function parseCheckboxOptions(text: string): ParsedOptionState[] {
  const options: ParsedOptionState[] = [];
  const re = /^\s*[❯>]?\s*((?:\[[ xX]\])|☐|☑|☒|✔)\s*([^\r\n]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const label = cleanOptionLabel(m[2]);
    if (!label) continue;
    const mark = m[1];
    options.push({
      label,
      value: String(options.length + 1),
      highlighted: leadingMenuCursor(m[0]),
      selected: mark === "☑" || mark === "☒" || mark === "✔" || /\[[xX]\]/.test(mark),
      line: text.slice(0, m.index).split("\n").length - 1,
    });
  }
  return options;
}

export function cleanOptionLabel(value: string): string {
  return String(value || "")
    .replace(/─+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseClaudeNumberedPrompt(text: string): ParsedPrompt | null {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const allOptions = parseNumberedOptions(lines.join("\n"));
  const options = lastNumberedOptionCluster(allOptions);
  if (options.length < 2) return null;
  const lastOption = options[options.length - 1];
  if (lines.slice(lastOption.line + 1).some(composerPromptLine)) return null;
  const hasActiveFooter = lines.some((line, index) =>
    index > lastOption.line
      && index <= lastOption.line + 5
      && /(?:Esc\s*to\s*(?:cancel|reject|exit)|Enter\s*to\s*(?:confirm|select)|Tab\s*to\s*amend)/i.test(line),
  );
  const cursorOnOption = options.some((option) => option.highlighted);
  if (!hasActiveFooter && !cursorOnOption) return null;
  const before = lines.slice(0, options[0].line).join("\n");
  const question = findQuestion(before) || "Choose an option";
  return {
    question,
    options: options.map((opt) => [opt.label, opt.value]),
  };
}

function leadingMenuCursor(match: string): boolean {
  return /^\s*[❯>]/.test(match);
}

function composerPromptLine(line: string): boolean {
  const marked = /^[❯›](?:\s+([\s\S]*))?$/.exec(line.trim());
  if (!marked) return false;
  const body = (marked[1] || "").trim();
  if (!body) return true;
  return !/^(?:\d+|[A-C])[.)]\s/.test(body);
}

function lastNumberedOptionCluster(options: ParsedOptionState[]): ParsedOptionState[] {
  let start = options.length - 1;
  while (start > 0 && options[start].line - options[start - 1].line <= 2) start--;
  return options.slice(start);
}

export function parseClaudeLetteredPrompt(text: string): ParsedPrompt | null {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const optionStarts: Array<{ index: number; letter: string; label: string }> = [];
  const optionRe = /^\s*(?:[-*]\s*)?([A-Z])[.)]\s+(.+?)\s*$/;
  for (let i = 0; i < lines.length; i++) {
    const m = optionRe.exec(lines[i]);
    if (!m || !/[A-C]/.test(m[1])) continue;
    optionStarts.push({ index: i, letter: m[1], label: m[2] });
  }
  if (optionStarts.length < 3) return null;

  const options: ParsedOptionState[] = [];
  for (let i = 0; i < optionStarts.length; i++) {
    const start = optionStarts[i];
    const end = i + 1 < optionStarts.length ? optionStarts[i + 1].index : lines.length;
    const parts = [start.label];
    for (let j = start.index + 1; j < end; j++) {
      const t = lines[j].trim();
      if (!t) break;
      if (isClaudeFooterLine(t)) break;
      if (/^Step\s+\d+\s+of\s+\d+\b/i.test(t)) break;
      if (t.endsWith("?")) break;
      parts.push(t);
    }
    options.push({
      label: cleanOptionLabel(parts.join(" ")),
      value: start.letter,
      highlighted: false,
      selected: false,
      line: start.index,
    });
  }

  const groups = groupLetteredOptions(lines, optionStarts);
  const question = groups.length > 1
    ? findCompoundTitle(lines, groups[0].questionIndex) || groups[0].question || "Choose an option"
    : groups[0]?.question || findQuestion(lines.slice(0, optionStarts[0].index).join("\n")) || "Choose an option";
  const sections = groups.length > 1
    ? groups.map((group, i) => ({
        label: group.title || "Step " + String(i + 1),
        active: i === 0,
        completed: false,
      }))
    : undefined;

  return {
    question,
    options: options.map((opt) => [opt.label, opt.value]),
    sections,
    multiSelect: false,
    submitAvailable: false,
  };
}

export function isClaudeFooterLine(line: string): boolean {
  return line.indexOf("Baked for") !== -1
    || line.indexOf("Cogitated for") !== -1
    || line.indexOf("Spelunking") !== -1
    || line.indexOf("auto mode on") !== -1
    || line.indexOf("────────────────") !== -1
    || line === "❯";
}

export function groupLetteredOptions(
  lines: string[],
  starts: Array<{ index: number; letter: string; label: string }>,
): Array<{ question: string; questionIndex: number; title: string | null }> {
  const groups: Array<{ question: string; questionIndex: number; title: string | null }> = [];
  for (let i = 0; i < starts.length; i++) {
    if (starts[i].letter !== "A") continue;
    const questionIndex = nearestQuestionIndex(lines, starts[i].index);
    const title = nearestSectionTitle(lines, questionIndex);
  groups.push({
      question: questionIndex >= 0 ? cleanClaudeLine(lines[questionIndex]) : "",
      questionIndex,
      title,
    });
  }
  return groups;
}

export function nearestQuestionIndex(lines: string[], beforeIndex: number): number {
  const start = Math.max(0, beforeIndex - 8);
  for (let i = beforeIndex - 1; i >= start; i--) {
    const t = lines[i].trim();
    if (t.endsWith("?")) return i;
  }
  return -1;
}

export function nearestSectionTitle(lines: string[], questionIndex: number): string | null {
  if (questionIndex < 0) return null;
  for (let i = questionIndex - 1; i >= Math.max(0, questionIndex - 5); i--) {
    const t = cleanClaudeLine(lines[i]);
    if (!t) continue;
    const step = /^Step\s+\d+\s+of\s+\d+\s+[—-]\s+(.+)$/i.exec(t);
    if (step && step[1]) return step[1].trim();
    if (!t.endsWith("?") && !/^[❯>]/.test(t)) return t;
  }
  return null;
}

export function findCompoundTitle(lines: string[], beforeQuestionIndex: number): string | null {
  if (beforeQuestionIndex < 0) return null;
  for (let i = beforeQuestionIndex - 1; i >= Math.max(0, beforeQuestionIndex - 8); i--) {
    const t = cleanClaudeLine(lines[i]);
    if (!t) continue;
    if (/^Step\s+\d+\s+of\s+\d+\b/i.test(t)) continue;
    if (t.endsWith("?") || /^[❯>]/.test(t)) continue;
    return t;
  }
  return null;
}

export function cleanClaudeLine(line: string): string {
  return String(line || "").trim().replace(/^⏺\s*/, "").trim();
}

export function findQuestion(text: string): string {
  const lines = String(text || "").split("\n").map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].endsWith("?")) return lines[i];
  }
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

export function buildClaudePromptResponse(optionIndex: number, screen: string): string[] {
  const firstRun = firstRunResponse(optionIndex, screen);
  if (firstRun) return firstRun;
  if (isClaudeLoginScreen(screen)) return [];
  if (optionIndex === WIZARD_SUBMIT_VALUE - 1) return buildWizardSubmitResponse(screen);
  if (optionIndex >= WIZARD_MULTI_MASK_BASE - 1) {
    return buildWizardMultiSelectResponse(optionIndex - (WIZARD_MULTI_MASK_BASE - 1), screen);
  }
  const steps = moveToOption(optionIndex, screen);
  steps.push("DQ==");
  if (parseClaudeWizardPrompt(screen) && !parseClaudeWizardPrompt(screen)?.multiSelect) steps.push("CQ==");
  return steps;
}

export interface ClaudeOnboardingPrompt {
  question: string;
  options: [string, string][];
  frameKey: string;
  step: string;
  safeChoice: string;
}

export function claudeOnboardingPrompt(screen: string): ClaudeOnboardingPrompt | null {
  const lines = String(screen || "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map(onboardingRow);
  const candidates = lines.flatMap((line, index) => {
    const match = /^\s*([❯>])?\s*(\d+)\.[ ]+(.*?)\s*$/.exec(line);
    return match ? [{ focused: Boolean(match[1]), number: match[2], label: match[3].trim(), line: index }] : [];
  });
  const options = candidates.slice(-3);
  if (options.length !== 3 || options.some((option, index) => option.number !== String(index + 1))) return null;
  if (options.filter((option) => option.focused).length !== 1) return null;
  const first = options[0].line;
  const last = options[2].line;
  if (last - first > 4) return null;
  const footer = lines.slice(last + 1, last + 4).join(" ").toLowerCase();
  if (!footer.includes("enter") || !footer.includes("esc")) return null;
  let question = "";
  for (let index = first - 1; index >= Math.max(0, first - 5); index--) {
    if (lines[index].endsWith("?")) {
      question = lines[index];
      break;
    }
  }
  const questionWords = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!questionWords.includes("auto") || !questionWords.includes("environment")) return null;
  const labels = options.map((option) => normalizeOnboardingLabel(option.label));
  const target = labels.findIndex((label) => label.startsWith("not now"));
  if (target < 0 || labels.filter((label) => label.startsWith("yes")).length !== 1) return null;
  if (labels.filter((label) => label.startsWith("don't show again")).length !== 1) return null;
  const current = options.findIndex((option) => option.focused);
  const step = current === target ? "DQ==" : target > current ? "ag==" : "aw==";
  return {
    question,
    options: options.map((option) => [option.label, option.number]),
    frameKey: `onboarding:focus-${current}:target-${target}`,
    step,
    safeChoice: options[target].number,
  };
}

export function claudeOnboardingNotNowStep(screen: string): { frameKey: string; step: string } | null {
  const prompt = claudeOnboardingPrompt(screen);
  return prompt ? { frameKey: prompt.frameKey, step: prompt.step } : null;
}

function onboardingRow(row: string): string {
  return row
    .replace(/^\s*[│┃║]\s*/, "")
    .replace(/\s*[│┃║]\s*$/, "")
    .trim();
}

function normalizeOnboardingLabel(label: string): string {
  return label.toLowerCase().replace(/[’‘]/g, "'").trim();
}

export function moveToOption(targetIndex: number, screen: string): string[] {
  const trustIndex = claudeFolderTrustHighlightedOptionIndex(screen);
  const current = trustIndex ?? currentHighlightedOptionIndex(screen);
  const delta = targetIndex - current;
  const steps: string[] = [];
  const key = trustIndex !== null
    ? (delta >= 0 ? "G1tC" : "G1tB")
    : (delta >= 0 ? "ag==" : "aw==");
  for (let i = 0; i < Math.abs(delta); i++) steps.push(key);
  return steps;
}

export function currentHighlightedOptionIndex(screen: string): number {
  const imports = claudeExternalImportsPrompt(screen);
  if (imports) return imports.focusedIndex;
  const trustIndex = claudeFolderTrustHighlightedOptionIndex(screen);
  if (trustIndex !== null) return trustIndex;
  const body = wizardBody(screen);
  const numbered = parseNumberedOptions(body);
  const options = numbered.length >= 2 ? numbered : parseWizardOptions(body);
  const idx = options.findIndex((opt) => opt.highlighted);
  return idx >= 0 ? idx : 0;
}

export function buildWizardMultiSelectResponse(mask: number, screen: string): string[] {
  const options = parseWizardOptions(wizardBody(screen));
  const steps: string[] = [];
  let current = currentHighlightedOptionIndex(screen);
  for (let i = 0; i < options.length; i++) {
    const desired = (mask & (1 << i)) !== 0;
    if (options[i].selected === desired) continue;
    const delta = i - current;
    const key = delta >= 0 ? "ag==" : "aw==";
    for (let j = 0; j < Math.abs(delta); j++) steps.push(key);
    steps.push("IA==");
    current = i;
  }
  steps.push("CQ==");
  return steps;
}

export function buildWizardSubmitResponse(screen: string): string[] {
  const parsed = parseClaudeWizardPrompt(screen);
  const steps: string[] = [];
  const active = parsed?.sections?.findIndex((section: { active?: boolean }) => section.active) ?? -1;
  const count = parsed?.sections?.length ?? 0;
  const moves = active >= 0 && count > active ? count - active : 1;
  for (let i = 0; i < moves; i++) steps.push("G1tD");
  steps.push("DQ==");
  return steps;
}
