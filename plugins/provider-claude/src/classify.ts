import { claudeFirstRunPrompt, isClaudeAuthQuestion } from "./firstRun";
import { usageParseTodayClock } from "./usage";
import { parseClaudeWizardPrompt } from "./prompts";
import { claudeExternalImportsPrompt } from "./externalImports";
import { claudeFolderTrustPrompt } from "./folderTrust";

export interface TabStateSnapshot {
  tabId: string;
  agentType: string;
  sessionId?: string | null;
  cwd?: string | null;
  screenText: string;
}

type TabState =
  | "working"
  | "waiting_on_auth"
  | "update_prompt"
  | "rate_limited"
  | "clarifying_question"
  | "idle_stuck"
  | "unknown";

interface TabStateAction {
  keys?: string[];
  delayedResume?: { at: string; text: string; thenKeys?: string[] };
  surface?: { kind: string; payload: unknown };
}

export interface TabStateClassification {
  state: TabState;
  confidence: number;
  data?: { resetAt?: string; questions?: string[] };
  action?: TabStateAction;
}

// Must match the core reactor's GLOBAL_THRESHOLD (state_reactor.rs) — below it the reactor would reject the verdict.
const CLASSIFY_THRESHOLD = 0.8;

// Buffer past the parsed reset so `continue your work` lands after the limit actually clears.
const RESUME_BUFFER_MS = 60 * 1000;

export function classifyClaudeTabState(snapshot: TabStateSnapshot): TabStateClassification | null {
  // Normalize CRLF/CR → LF: the structural patterns below match on \n boundaries.
  const screen = String((snapshot && snapshot.screenText) || "").replace(/\r\n?/g, "\n");
  if (!screen.trim()) return null;
  const imports = claudeExternalImportsPrompt(screen);
  if (imports) {
    return {
      state: "clarifying_question",
      confidence: 1,
      data: { questions: [imports.question] },
      action: { surface: { kind: "clarifying_question", payload: { questions: [imports.question] } } },
    };
  }

  const firstRun = claudeFirstRunPrompt(screen);
  if (firstRun && isClaudeAuthQuestion(firstRun.prompt.question)) return {
    state: "waiting_on_auth", confidence: 0.95,
    action: { surface: { kind: "auth_prompt", payload: { reason: "login_detected" } } },
  };
  if (firstRun) return {
    state: "clarifying_question", confidence: 1,
    data: { questions: [firstRun.prompt.question] },
    action: { surface: { kind: "clarifying_question", payload: { questions: [firstRun.prompt.question] } } },
  };

  // Busy veto: a streaming tab is never parked, so a mid-turn menu isn't read as a prompt.
  if (looksBusy(screen)) return { state: "working", confidence: 0 };

  const folderTrust = claudeFolderTrustPrompt(screen);
  if (folderTrust) {
    return {
      state: "clarifying_question",
      confidence: 1,
      data: { questions: [folderTrust.question] },
      action: { surface: { kind: "clarifying_question", payload: { questions: [folderTrust.question] } } },
    };
  }

  const activeChoice = activeTerminalChoiceBlock(screen);
  const authHeading = activeChoice ? choiceHeadingText(screen, activeChoice) : "";
  const authConfidence = activeChoice
    ? scoreAuthPrompt(
        [authHeading, ...activeChoice.options.map((option) => option.label)].filter(Boolean).join("\n"),
      )
    : scoreStandaloneAuthPrompt(screen);
  if (authConfidence >= CLASSIFY_THRESHOLD) {
    return {
      state: "waiting_on_auth",
      confidence: authConfidence,
      action: { surface: { kind: "auth_prompt", payload: { reason: "login_detected" } } },
    };
  }

  // Rate-limit menu → confirm-wait + schedule resume.
  const rl = scoreRateLimit(screen, host.unixNowMs());
  if (rl.confidence >= CLASSIFY_THRESHOLD && rl.waitKeys && rl.waitKeys.length > 0) {
    const action: TabStateAction = { keys: rl.waitKeys };
    const data: { resetAt?: string } = {};
    if (rl.resetAtMs !== null) {
      data.resetAt = new Date(rl.resetAtMs).toISOString();
      action.delayedResume = {
        at: new Date(rl.resetAtMs + RESUME_BUFFER_MS).toISOString(),
        text: "continue your work",
        thenKeys: ["enter"],
      };
    } else {
      // Reset time didn't parse — confirm the wait but surface for a manual resume rather than schedule blindly.
      action.surface = { kind: "rate_limit", payload: { reason: "reset_time_unparsed" } };
    }
    return {
      state: "rate_limited",
      confidence: rl.confidence,
      data: rl.resetAtMs !== null ? data : undefined,
      action: action,
    };
  }

  // Clarifying question → surface only, never auto-answer.
  const cq = scoreClarifyingQuestion(screen);
  if (cq.confidence >= CLASSIFY_THRESHOLD && cq.questions.length > 0) {
    return {
      state: "clarifying_question",
      confidence: cq.confidence,
      data: { questions: cq.questions },
      action: { surface: { kind: "clarifying_question", payload: { questions: cq.questions } } },
    };
  }

  const onboardingQuestion = detectFirstRunOnboardingPrompt(screen);
  if (onboardingQuestion) {
    return {
      state: "clarifying_question",
      confidence: 0.9,
      data: { questions: [onboardingQuestion] },
      action: { surface: { kind: "clarifying_question", payload: { questions: [onboardingQuestion] } } },
    };
  }

  // Some signal but not a confident verdict → no action, so the reactor never fires on a partial read.
  const partial = rl.confidence > cq.confidence ? rl.confidence : cq.confidence;
  if (partial > 0) return { state: "unknown", confidence: partial };

  return { state: "working", confidence: 0 };
}

interface ClaudeMenuOption { highlighted: boolean; label: string }

// A menu line like `> 1. Label`; the leading glyph (if present) marks the highlighted option.
const CLAUDE_MENU_OPTION_RE = /^[ \t]*([>❯▶➤])?[ \t]*(\d+)[.)][ \t]+(.+?)[ \t]*$/;

function parseClaudeMenuOptions(screen: string): ClaudeMenuOption[] {
  const lines = String(screen || "").split("\n");
  const options: ClaudeMenuOption[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = CLAUDE_MENU_OPTION_RE.exec(lines[i]);
    if (!m) continue;
    options.push({ highlighted: !!m[1], label: m[3] });
  }
  return options;
}

// Keys to move from the highlighted option to `targetIdx`, then confirm — the caller must have located a concrete target.
function navigationKeys(options: ClaudeMenuOption[], targetIdx: number): string[] {
  let highlightIdx = -1;
  for (let i = 0; i < options.length; i++) {
    if (options[i].highlighted) { highlightIdx = i; break; }
  }
  if (highlightIdx === -1) highlightIdx = 0; // claude defaults to option 1
  const keys: string[] = [];
  const delta = targetIdx - highlightIdx;
  if (delta > 0) for (let i = 0; i < delta; i++) keys.push("down");
  else if (delta < 0) for (let i = 0; i < -delta; i++) keys.push("up");
  keys.push("enter");
  return keys;
}

// Active-stream markers: a hard veto so a menu rendered mid-stream is never read as a prompt.
function looksBusy(screen: string): boolean {
  const s = String(screen || "");
  return (
    /\besc to interrupt\b/i.test(s) ||
    /\bctrl\+c to (?:cancel|stop|interrupt|quit)\b/i.test(s) ||
    /\bWorking[….]/.test(s) ||
    /\((?:esc|ctrl\+c) to interrupt\)/i.test(s)
  );
}

interface RateLimitScore { confidence: number; waitKeys: string[] | null; resetAtMs: number | null }

// numbered menu offering both wait and upgrade; matched on shape, never vendor wording.
function scoreRateLimit(screen: string, nowMs: number): RateLimitScore {
  const options = parseClaudeMenuOptions(screen);
  let waitIdx = -1;
  let hasUpgradeOption = false;
  for (let i = 0; i < options.length; i++) {
    const label = options[i].label;
    if (/\bupgrade\b/i.test(label)) hasUpgradeOption = true;
    if (waitIdx === -1 && /\b(?:wait|stop and wait)\b/i.test(label) && !/\bupgrade\b/i.test(label)) {
      waitIdx = i;
    }
  }
  const sigWaitUpgradeMenu = waitIdx !== -1 && hasUpgradeOption;       // 0.50
  const sigLimitWord =
    /\b(?:session|usage|rate|message|weekly)\s+limit\b/i.test(screen) ||
    /\blimit\b[\s\S]{0,40}\breset/i.test(screen);                       // 0.25
  const sigResetClock = /\breset[s]?\b[\s\S]{0,40}\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(screen); // 0.15
  const sigConfirmFooter = /\bto confirm\b/i.test(screen) && /\bto (?:cancel|exit)\b/i.test(screen); // 0.10

  let confidence = 0;
  if (sigWaitUpgradeMenu) confidence += 0.5;
  if (sigLimitWord) confidence += 0.25;
  if (sigResetClock) confidence += 0.15;
  if (sigConfirmFooter) confidence += 0.1;
  if (confidence > 1) confidence = 1;

  // Only navigate when the actionable menu signal is present.
  const waitKeys = sigWaitUpgradeMenu ? navigationKeys(options, waitIdx) : null;
  const resetAtMs = parseResetClock(screen, nowMs);
  return { confidence: confidence, waitKeys: waitKeys, resetAtMs: resetAtMs };
}

// local zone (which the daemon shares), so resolve the next occurrence locally.
function parseResetClock(screen: string, nowMs: number): number | null {
  const m = /\breset[s]?\b[^\n]{0,40}?(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i.exec(String(screen || ""));
  if (!m) return null;
  return usageParseTodayClock(m[1], nowMs);
}

interface ClarifyScore { confidence: number; questions: string[] }

function scoreClarifyingQuestion(screen: string): ClarifyScore {
  const wizardPrompt = parseClaudeWizardPrompt(screen);
  if (wizardPrompt?.multiSelect === true) {
    return { confidence: 1, questions: [wizardPrompt.question] };
  }
  const block = activeClarifyingPromptBlock(screen);
  const options = block?.options ?? [];
  const questions = block?.questions ?? [];
  const sigMenu = options.length >= 2;                                  // 0.35
  const sigQuestion = questions.length > 0;                             // 0.30
  const sigConfirmFooter = !!block;                                     // 0.35

  let confidence = 0;
  if (sigMenu) confidence += 0.35;
  if (sigQuestion) confidence += 0.3;
  if (sigConfirmFooter) confidence += 0.35;
  if (confidence > 1) confidence = 1;
  return { confidence: confidence, questions: questions };
}

interface ClarifyingPromptBlock {
  questions: string[];
  options: ClaudeMenuOption[];
}

interface ActiveTerminalChoiceBlock {
  footerIdx: number;
  options: ClaudeMenuOption[];
}

function activeTerminalChoiceBlock(screen: string): ActiveTerminalChoiceBlock | null {
  const lines = String(screen || "").split("\n");
  for (let footerIdx = lines.length - 1; footerIdx >= 0; footerIdx--) {
    if (!isActiveChoiceFooter(lines[footerIdx])) continue;
    if (lastMeaningfulLineIndex(lines) > footerIdx) return null;

    const options = contiguousOptionsAbove(lines, footerIdx);
    if (options.length >= 2 && options.some((option) => option.highlighted)) {
      return { footerIdx, options };
    }
  }
  return null;
}

function activeClarifyingPromptBlock(screen: string): ClarifyingPromptBlock | null {
  const lines = String(screen || "").split("\n");
  const choice = activeTerminalChoiceBlock(screen);
  if (!choice) return null;
  const questions = questionsAbove(lines, choice.footerIdx);
  if (questions.length === 0) {
    const prompt = promptAboveOptions(lines, choice.footerIdx);
    if (prompt) questions.push(prompt);
  }
  return questions.length > 0 ? { questions, options: choice.options } : null;
}

function isActiveChoiceFooter(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:press\s+)?enter\s+\S/i.test(trimmed) || isCancelOnlyChoiceFooter(trimmed);
}

function isCancelOnlyChoiceFooter(line: string): boolean {
  return /^esc\s+to\s+cancel(?:\s*[·•]\s*tab\s+to\s+amend)?$/i.test(line);
}

function lastMeaningfulLineIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (isDividerLine(line)) continue;
    return i;
  }
  return -1;
}

function isDividerLine(line: string): boolean {
  const stripped = line.replace(/\s/g, "");
  return stripped.length >= 8 && /^[─━═-]+$/.test(stripped);
}

function contiguousOptionsAbove(lines: string[], footerIdx: number): ClaudeMenuOption[] {
  const options: ClaudeMenuOption[] = [];
  for (let i = footerIdx - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) {
      if (options.length > 0) break;
      continue;
    }
    const m = CLAUDE_MENU_OPTION_RE.exec(lines[i]);
    if (!m) {
      if (options.length > 0) break;
      continue;
    }
    options.push({ highlighted: !!m[1], label: m[3] });
  }
  return options.reverse();
}

function promptAboveOptions(lines: string[], footerIdx: number): string | null {
  for (let i = footerIdx - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || CLAUDE_MENU_OPTION_RE.test(lines[i]) || isDividerLine(line)) continue;
    return line;
  }
  return null;
}

// Lines ending in a question mark above the active option block — the surfaced payload.
function questionsAbove(lines: string[], footerIdx: number): string[] {
  const out: string[] = [];
  for (let i = footerIdx - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length > 1 && line.charAt(line.length - 1) === "?") out.push(line);
    if (out.length > 0 && CLAUDE_MENU_OPTION_RE.test(line)) continue;
    if (out.length > 0 && !line) break;
  }
  return out.reverse();
}

// Auth prose is scored only inside structurally active choice blocks and their immediate heading.
function scoreAuthPrompt(screen: string): number {
  const s = String(screen || "");
  let score = 0;
  if (/\bsign[ -]?in\b/i.test(s)) score += 0.5;
  if (/\blog[ -]?in\b/i.test(s)) score += 0.5;
  if (/\bselect\s+login\s+method\b/i.test(s)) score += 0.5;
  if (/\bsession\s+expired\b/i.test(s)) score += 0.5;
  if (/\bauthenticat(?:e|ion|ing)\b/i.test(s)) score += 0.5;
  if (/\bo\s?auth\b/i.test(s)) score += 0.6;
  if (/\bapi key\b/i.test(s)) score += 0.6;
  if (/paste\b[^\n]*\b(token|key|code|credential)/i.test(s)) score += 0.6;
  if (/\bauthorization code\b/i.test(s)) score += 0.6;
  if (/enter your\b[^\n]*\b(api key|token|credential)/i.test(s)) score += 0.6;
  if (/\bclaude\s+account\b/i.test(s) && /\bconsole\s+account\b/i.test(s)) score += 0.4;
  return score > 1 ? 1 : score;
}

function hasLiveComposerPrompt(lines: string[]): boolean {
  let seen = 0;
  for (let i = lines.length - 1; i >= 0 && seen < 4; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed || isDividerLine(trimmed)) continue;
    seen++;
    if (
      /^[❯›](?:\s+|$)/.test(trimmed) &&
      !CLAUDE_MENU_OPTION_RE.test(lines[i]) &&
      !/^[❯›]\s*[✔✓]\s+/.test(trimmed)
    ) {
      return true;
    }
  }
  return false;
}

function hasHighlightedMenu(screen: string, lines: string[]): boolean {
  const numbered = parseClaudeMenuOptions(screen);
  if (numbered.length >= 2 && numbered.some((option) => option.highlighted)) return true;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*[❯›]\s+\S/.test(lines[i])) continue;
    let siblings = 0;
    for (let j = i + 1; j < lines.length && j <= i + 8; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed || isDividerLine(trimmed)) break;
      if (/^\s{2,}\S/.test(lines[j])) siblings++;
    }
    for (let j = i - 1; j >= 0 && j >= i - 8; j--) {
      const trimmed = lines[j].trim();
      if (!trimmed || isDividerLine(trimmed)) break;
      if (/^\s{2,}\S/.test(lines[j])) siblings++;
    }
    if (siblings >= 2) return true;
  }
  return false;
}

function choiceHeadingText(screen: string, choice: ActiveTerminalChoiceBlock): string {
  const lines = String(screen || "").split("\n");
  const out: string[] = [];
  let passedOptions = false;
  for (let i = choice.footerIdx - 1; i >= 0 && out.length < 4; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed || isDividerLine(trimmed)) {
      if (passedOptions && out.length > 0) break;
      continue;
    }
    if (CLAUDE_MENU_OPTION_RE.test(lines[i])) {
      passedOptions = true;
      continue;
    }
    if (passedOptions) out.push(trimmed);
  }
  return out.reverse().join("\n");
}

function scoreStandaloneAuthPrompt(screen: string): number {
  const lines = String(screen || "").split("\n");
  if (hasLiveComposerPrompt(lines)) return 0;
  const lastIdx = lastMeaningfulLineIndex(lines);
  if (lastIdx < 0) return 0;
  const tail = lines.slice(Math.max(0, lastIdx - 5), lastIdx + 1).join("\n");
  if (/paste\s+code\s+here\s+if\s+prompted/i.test(tail)) return 0.95;
  if (/\bselect\s+login\s+method\b/i.test(screen)) {
    const options = parseClaudeMenuOptions(screen);
    if (options.length >= 2 && options.some((option) => option.highlighted)) return 0.95;
  }
  return 0;
}

function detectFirstRunOnboardingPrompt(screen: string): string | null {
  const lines = String(screen || "").split("\n");
  if (hasLiveComposerPrompt(lines)) return null;
  const lastIdx = lastMeaningfulLineIndex(lines);
  if (lastIdx < 0) return null;
  const lastLine = lines[lastIdx].trim();
  // Single-key continuation notice (e.g. Claude's first-run Security notes).
  if (/^press\s+enter\s+to\s+continue(?:\s*[·•].*)?$/i.test(lastLine)) {
    for (let i = 0; i < lastIdx; i++) {
      const candidate = lines[i].trim();
      if (candidate && !isDividerLine(candidate) && candidate.length <= 120) return candidate;
    }
    return "Press Enter to continue";
  }
  // First-run and mid-session theme picker places a live preview below numbered or unnumbered choices.
  if (/choose\s+the\s+text\s+style/i.test(screen) || /to\s+change\s+this\s+later,\s*run\s+\/theme/i.test(screen)) {
    if (hasHighlightedMenu(screen, lines)) {
      return "Choose the text style that looks best with your terminal";
    }
  }
  return null;
}
