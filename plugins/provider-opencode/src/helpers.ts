import { ioResolve } from "@codeterm/plugin-sdk";
import {cliGeneration} from "./cliLaunch";
import { ioSqlite, type HostIoSteps } from "@codeterm/plugin-sdk";
import modelRejections from "./modelRejections.json";
import { modelMetadata, modelUnavailable, rejectedModelIds } from "./turnErrors";
import type { FetchOpts, ModelInfo, ParsedPrompt } from "@codeterm/plugin-sdk";
import { parseModelVariants } from "./modelVariants";
import { orderOpencodeModels } from "./freeModel";
import { bindingModelSwitchSource } from "./bindingModelSwitch";
import { opencodeFileDiffs } from "./fileDiffs";
import { taskAgentFields } from "./subagentActivity";
import { fileDiffFromEdit, type FileDiff } from "@codeterm/chat-core";

// Constants and regexes
export const CODETERM_OPENCODE_PLUGIN_MARKER = "codeterm-opencode-session-binding-v9";
export const CODETERM_OPENCODE_PLUGIN_OWNERSHIP_PREFIX = "codeterm-opencode-session-binding-v";
export const QUESTION_MENU_RE = /^\s*(?:[>❯▶➤→●]\s*)?(\d+)[.)]\s+(.+?)\s*$/;
export const QUESTION_MENU_SELECTORS = [">", "❯", "▶", "➤", "→", "●"];
export const PICKER_TITLE_RE = /^(Select model|Connect a provider)\b.*\besc\b/i;
// json_extract parses a row whole; only user rows carrying diffs outgrow these bounds.
export const ASSISTANT_MESSAGE_MAX_BYTES = 1 << 20;
export const MESSAGE_ROLE_MAX_BYTES = 16 << 20;
export let lastPromptShape: "horizontal" | "vertical" = "horizontal";

// Types
export interface QuestionMenuCluster {
  question: string;
  cluster: { value: string; label: string; idx: number; sel: boolean }[];
}

export interface ModalPickerCluster {
  question: string;
  cluster: { value: string; label: string; idx: number; sel: boolean }[];
}

export interface ModelGroupUsage {
  group: string;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micros: number;
  spend_cents?: number;
  spend_limit_cents?: number;
  spend_remaining_cents?: number;
  spend_resets_at_ms?: number;
}

export interface OpencodeConfig {
  $schema?: string;
  plugin?: unknown[];
}
export interface OpencodeSessionRow {
  id?: string;
  directory?: string;
  title?: string;
  time_created?: number;
  time_updated?: number;
}
export interface OpencodePart {
  type?: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: { input?: unknown; output?: unknown; content?: unknown; metadata?: unknown; status?: string; title?: unknown };
}

export interface ModelUsageRow {
  g?: string;
  messages?: number;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  cost?: number;
}

export interface CanonicalToolFields {
  kind: string;
  summary: string;
  detail: string;
  edits: Array<{ path: string; old: string; new: string }>;
}

// Prompt parsing
export function parsePermissionPrompt(text: string): ParsedPrompt | null {
  const lines = String(text || "").split("\n").map(cleanPromptLine);
  let permIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].indexOf("Permission required") !== -1) { permIdx = i; break; }
  }
  if (permIdx < 0) return null;

  let optLine: string | null = null;
  for (let j = permIdx; j < lines.length; j++) {
    const lc = lines[j].toLowerCase();
    if (
      (lc.indexOf("allow") !== -1 || lc.indexOf("reject") !== -1 || lc.indexOf("deny") !== -1) &&
      lc.indexOf("permission required") === -1
    ) { optLine = lines[j]; break; }
  }
  if (!optLine) return null;
  const labels = optLine.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
  if (labels.length < 2) return null;

  let question = "";
  for (let k = permIdx + 1; k < lines.length; k++) {
    const q = lines[k];
    if (q && q.toLowerCase() !== "patterns") { question = q; break; }
  }
  lastPromptShape = "horizontal";
  return {
    question: question || "Permission required",
    options: labels.map((label, idx) => [label, String(idx + 1)]),
  };
}

export function collectQuestionMenuPrompt(text: string): QuestionMenuCluster | null {
  const lines = String(text || "").split("\n").map(cleanPromptLine);
  const start = Math.max(0, lines.length - 30);
  const rows: { value: string; label: string; idx: number; sel: boolean }[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const m = QUESTION_MENU_RE.exec(line);
    if (m && m[2].trim()) {
      rows.push({ value: m[1], label: m[2].trim(), idx: i, sel: isQuestionMenuSelected(line) });
    }
  }
  if (rows.length < 2) return null;

  const cluster: typeof rows = [];
  let prev = rows[rows.length - 1].idx;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (prev - rows[i].idx <= 2 || cluster.length === 0) {
      cluster.unshift(rows[i]);
      prev = rows[i].idx;
    } else break;
  }
  if (cluster.length < 2 || !hasQuestionMenuFooter(lines, cluster[cluster.length - 1].idx)) return null;

  let question = "";
  for (let i = cluster[0].idx - 1; i >= start && cluster[0].idx - i <= 6; i--) {
    const q = lines[i];
    if (q && q.charAt(0) !== "#" && !isQuestionMenuFooter(q)) { question = q; break; }
  }
  return { question: question || "Select an option", cluster: cluster };
}

export function parseQuestionMenuPrompt(text: string): ParsedPrompt | null {
  const c = collectQuestionMenuPrompt(text);
  if (!c) return null;
  lastPromptShape = "vertical";
  return {
    question: c.question,
    options: c.cluster.map((row) => [row.label, row.value]),
  };
}

export function collectModalPickerPrompt(text: string): ModalPickerCluster | null {
  const rawLines = String(text || "").split("\n");
  const titleIdx = findModalPickerTitle(text);
  if (titleIdx < 0) return null;

  const searchIdx = findModalSearchLine(rawLines, titleIdx);
  if (searchIdx < 0) return null;
  const modalCol = rawLines[searchIdx].indexOf("Search");
  if (modalCol < 0) return null;

  const question = cleanPromptLine(rawLines[titleIdx].slice(modalCol)).replace(/\s+esc$/i, "").trim();
  const rows: { value: string; label: string; idx: number; sel: boolean }[] = [];
  let nextValue = 1;
  for (let i = searchIdx + 1; i < Math.min(rawLines.length, searchIdx + 22); i++) {
    const raw = rawLines[i];
    const label = modalPickerLabel(raw, modalCol);
    if (!label) continue;
    if (isModalPickerSection(label)) continue;
    rows.push({
      value: String(nextValue++),
      label,
      idx: i,
      sel: raw.slice(Math.max(0, modalCol - 4), modalCol + 2).indexOf("●") !== -1,
    });
  }
  if (rows.length < 2) return null;
  return { question: question || "Select an option", cluster: rows };
}

export function parseModalPickerPrompt(text: string): ParsedPrompt | null {
  const c = collectModalPickerPrompt(text);
  if (!c) return null;
  lastPromptShape = "vertical";
  return {
    question: c.question,
    options: c.cluster.map((row) => [row.label, row.value]),
  };
}

// Prompt line and element analysis
export function cleanPromptLine(line: string): string {
  return String(line)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[│┃|╎╏┆┊╭╮╯╰╹▀]/g, " ")
    .replace(/^[\s←⚠»·]+/, "")
    .replace(/[\s·»]+$/, "")
    .trim();
}

export function chunkHasQuestionMenuRow(chunk: string): boolean {
  const lines = String(chunk || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (QUESTION_MENU_RE.test(cleanPromptLine(lines[i]))) return true;
  }
  return false;
}

export function questionMenuHighlightIndex(text: string): number {
  const c = collectQuestionMenuPrompt(text);
  if (!c) return -1;
  return c.cluster.findIndex((row) => row.sel);
}

export function verticalPromptHighlightIndex(text: string): number {
  const modal = collectModalPickerPrompt(text);
  if (modal) return modal.cluster.findIndex((row) => row.sel);
  return questionMenuHighlightIndex(text);
}

export function isVerticalPrompt(text: string): boolean {
  return !!collectQuestionMenuPrompt(text) || !!collectModalPickerPrompt(text);
}

export function isQuestionMenuSelected(line: string): boolean {
  const first = String(line || "").trim().charAt(0);
  return QUESTION_MENU_SELECTORS.indexOf(first) !== -1;
}

export function findModalPickerTitle(text: string): number {
  const lines = String(text || "").split("\n");
  const start = Math.max(0, lines.length - 40);
  for (let i = lines.length - 1; i >= start; i--) {
    if (PICKER_TITLE_RE.test(cleanPromptLine(lines[i]))) return i;
  }
  return -1;
}

export function findModalSearchLine(lines: string[], titleIdx: number): number {
  for (let i = titleIdx + 1; i < Math.min(lines.length, titleIdx + 8); i++) {
    if (cleanPromptLine(lines[i]) === "Search") return i;
  }
  return -1;
}

export function modalPickerLabel(rawLine: string, modalCol: number): string {
  const cropped = rawLine.slice(modalCol, modalCol + 54);
  const label = cleanPromptLine(cropped).replace(/\s+/g, " ").trim();
  if (!label) return "";
  if (/^\/.+\b\d+\.\d+\.\d+\b/.test(label)) return "";
  return label;
}

export function isModalPickerSection(label: string): boolean {
  const lc = label.toLowerCase();
  return (
    lc === "search" ||
    lc === "popular" ||
    lc === "providers" ||
    lc === "popular providers" ||
    lc.indexOf("view all providers") === 0
  );
}

export function hasQuestionMenuFooter(lines: string[], lastOptionIdx: number): boolean {
  for (let i = lastOptionIdx + 1; i < Math.min(lines.length, lastOptionIdx + 7); i++) {
    if (isQuestionMenuFooter(lines[i])) return true;
  }
  return false;
}

export function isQuestionMenuFooter(line: string): boolean {
  const lc = String(line || "").toLowerCase();
  return lc.indexOf("select") !== -1 && lc.indexOf("submit") !== -1 && lc.indexOf("dismiss") !== -1;
}

// Model discovery (requires host.exec, host.fs, etc. passed as parameter or from global host)
declare const host: import("@codeterm/plugin-sdk").Host;

const MODEL_CATALOGUE_TTL_MS = 10 * 60 * 1000;
// WHY: an attempt cut off by its call deadline never settles; past the longest deadline a new call retries.
const MODEL_ATTEMPT_PENDING_MS = 30 * 1000;
interface CatalogueAttempt {
  stamp: string;
  since: number;
  pending: boolean;
  models: ModelInfo[] | null;
}
let modelCatalogue: CatalogueAttempt | null = null;
let lastGoodCatalogue: ModelInfo[] | null = null;

export function cachedOpencodeModels(): ModelInfo[] | null {
  return lastGoodCatalogue;
}

export function* discoverOpencodeModels(inputFingerprint?: string | null): HostIoSteps<ModelInfo[] | null> {
  return (yield* withOpencodeModels(inputFingerprint, (models) => models));
}

export function* withOpencodeModels<T>(inputFingerprint: string | null | undefined, then: (models: ModelInfo[] | null) => T | HostIoSteps<T>): HostIoSteps<T> {
  const now = host.unixNowMs();
  if (inputFingerprint === undefined && modelCatalogue?.pending) return yield* ioResolve(then(null));
  const stamp = inputFingerprint ?? "unresolved";
  const reuseMs = modelCatalogue?.pending ? MODEL_ATTEMPT_PENDING_MS : MODEL_CATALOGUE_TTL_MS;
  if (modelCatalogue && modelCatalogue.stamp === stamp && now >= modelCatalogue.since && now - modelCatalogue.since < reuseMs) {
    return yield* ioResolve(then(modelCatalogue.pending ? null : modelCatalogue.models));
  }
  const attempt: CatalogueAttempt = { stamp, since: now, pending: true, models: null };
  modelCatalogue = attempt;
  let rejected: Set<string> | null = null;
  const settle = function* (models: ModelInfo[]): HostIoSteps<boolean> {
    if (rejected === null) rejected = yield* rejectedModelSet();
    if (modelCatalogue !== attempt) return false;
    attempt.pending = false;
    attempt.models = models.filter((model) => !rejected!.has(model.id));
    attempt.since = host.unixNowMs();
    lastGoodCatalogue = attempt.models;
    return true;
  };
  // WHY: the plain list is small and fast; verbose output only enriches it and can exceed the host output cap.
  const plain = yield* probeModels(false);
  if (modelCatalogue !== attempt) return yield* ioResolve(then(null));
  const identities = completeModelOutput(plain) ? parseOpencodeModels(plain.stdout) : null;
  if (identities !== null && !(yield* settle(identities))) return yield* ioResolve(then(null));
  const verbose = yield* probeModels(true);
  if (modelCatalogue !== attempt) return yield* ioResolve(then(null));
  const enriched = completeModelOutput(verbose) ? parseOpencodeModels(verbose.stdout) : null;
  if (enriched !== null && !(yield* settle(enriched))) return yield* ioResolve(then(null));
  if (attempt.pending) {
    // A failed attempt is never cached: the next call retries while readers keep the last good list.
    modelCatalogue = null;
    return yield* ioResolve(then(null));
  }
  return yield* ioResolve(then(attempt.models));
}

interface ModelCommandResult {
  code?: number;
  stdout?: string;
  error?: string;
  truncated?: boolean;
}

function completeModelOutput(result: ModelCommandResult | null): result is ModelCommandResult & { stdout: string } {
  return result?.code === 0 && !result.error && !result.truncated && typeof result.stdout === "string";
}

function* probeModels(verbose: boolean): HostIoSteps<ModelCommandResult | null> {
  try {
    const generation=yield* cliGeneration();
    if (generation===2 && verbose) return null;
    // WHY: `opencode models [--verbose]` measured ~2.8-3.1 s on BLACKSTAR; 10 s bounds only a hung CLI.
    return yield* host.io.exec({ bin: "opencode", args: generation===2 ? ["models","--standalone"] : verbose ? ["models", "--verbose"] : ["models"], timeoutMs: 10000 });
  } catch { return null; }
}

export const MODEL_REJECTION_QUERY = modelRejections.query;

function* rejectedModelSet(): HostIoSteps<Set<string>> {
  const db = opencodeDbPath();
  if (!db || !(yield* host.io.fs.fileExists(db))) return new Set();
  const rows = (yield* host.io.fs.sqliteQuery<{ data: string }>(db, MODEL_REJECTION_QUERY, [ASSISTANT_MESSAGE_MAX_BYTES]));
  return rejectedModelIds(rows.map((row) => {
    const message = safeJson(row.data);
    return { model: sessionModelIdentity(message), message };
  }));
}

export function parseOpencodeModels(stdout: string): ModelInfo[] | null {
  if (stdout.length > 1_048_576) return null;
  const lines = stdout.split("\n");
  const variants = parseModelVariants(stdout);
  const metadata = modelMetadata(stdout);
  const models: ModelInfo[] = [];
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i].trim();
    if (!isModelId(id)) continue;
    if (isNonChatModel(id) || modelUnavailable(metadata.get(id))) continue;
    const efforts = variants.get(id);
    models.push({ id: id, displayName: displayNameFromId(id), group: groupFromModelId(id),
      ...(efforts ? { reasoningEfforts: efforts, ...(efforts.length ? { defaultReasoningEffort: "default" } : {}) } : {}),
    });
  }
  return models.length || metadata.size ? orderOpencodeModels(models, metadata) : null;
}

export function groupFromModelId(id: string): string | undefined {
  const slash = id.split("/");
  if (slash.length < 2) return undefined;
  const provider = slash[0].trim();
  if (!provider) return undefined;
  if (provider.toLowerCase() === "opencode") return "OpenCode Zen";
  return provider;
}

export function isModelId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(value);
}

const NON_CHAT_TOKENS = ["embed", "embedding", "embeddings", "tts", "whisper", "moderation", "rerank", "dall", "dalle", "image", "video", "imagine"];
export function isNonChatModel(id: string): boolean {
  const leaf = (id.split("/").pop() || id).toLowerCase();
  const toks = leaf.split(/[-_.]/);
  for (let i = 0; i < toks.length; i++) if (NON_CHAT_TOKENS.indexOf(toks[i]) !== -1) return true;
  return false;
}

// Group usage and balance
const GROUP_USAGE_SQL =
  "SELECT json_extract(data,'$.providerID') AS g, " +
  "COUNT(*) AS messages, " +
  "SUM(COALESCE(json_extract(data,'$.tokens.input'),0)) AS input, " +
  "SUM(COALESCE(json_extract(data,'$.tokens.output'),0)) AS output, " +
  "SUM(COALESCE(json_extract(data,'$.tokens.cache.read'),0)) AS cache_read, " +
  "SUM(COALESCE(json_extract(data,'$.tokens.cache.write'),0)) AS cache_write, " +
  "SUM(COALESCE(json_extract(data,'$.cost'),0)) AS cost " +
  "FROM message WHERE octet_length(data) <= " + ASSISTANT_MESSAGE_MAX_BYTES + " " +
  "AND json_extract(data,'$.role')='assistant' " +
  "AND json_extract(data,'$.providerID') IS NOT NULL GROUP BY g";
export const GROUP_USAGE_TTL_MS = 60_000;
let groupUsageCache: { stamp: string; atMs: number; rows: ModelUsageRow[] } | null = null;

// The WAL takes every write until a checkpoint, so the stamp covers both files.
export function* opencodeDbStamp(db: string): HostIoSteps<string | null> {
  const slash = Math.max(db.lastIndexOf("/"), db.lastIndexOf("\\"));
  if (slash < 0) return null;
  const name = db.slice(slash + 1);
  const entries = (yield* host.io.fs.readDir(db.slice(0, slash)));
  const stamps = [name, name + "-wal"].map((file) => {
    const entry = entries.find((e) => e.name === file);
    return entry ? entry.size + "@" + entry.modifiedMs : "-";
  });
  return stamps[0] === "-" ? null : db + "|" + stamps.join("|");
}

export function* withOpencodeGroupUsage<T>(then: (usage: ModelGroupUsage[]) => T | HostIoSteps<T>): HostIoSteps<T> {
  let rows: ModelUsageRow[] = [];
  try { rows = yield* readGroupUsageRows(); } catch { /* Balance remains readable without local spend history. */ }
  const balance = yield* readDeepseekBalance();
  return yield* ioResolve(then(groupUsageFromRows(rows, balance)));
}

function* readGroupUsageRows(): HostIoSteps<ModelUsageRow[]> {
  const db = opencodeDbPath();
  if (!db || !(yield* host.io.fs.fileExists(db))) return [];
  const stamp = (yield* opencodeDbStamp(db));
  const cached = groupUsageCache;
  if (stamp && cached && cached.stamp === stamp && host.unixNowMs() - cached.atMs < GROUP_USAGE_TTL_MS) {
    return cached.rows;
  }
  return yield* ioSqlite<ModelUsageRow, ModelUsageRow[]>(host.io.fs, db, GROUP_USAGE_SQL, [], function* (rows) {
    const currentStamp = yield* opencodeDbStamp(db);
    groupUsageCache = stamp && currentStamp === stamp ? { stamp, atMs: host.unixNowMs(), rows } : null;
    return rows;
  });
}

const DEEPSEEK_GROUP = "deepseek";

function groupUsageFromRows(rows: ModelUsageRow[], balance: number | null): ModelGroupUsage[] {
  const out: ModelGroupUsage[] = [];
  for (let i = 0; i < rows.length; i++) {
    const group = rows[i].g;
    if (typeof group !== "string" || !group) continue;
    const costMicros = Math.round(finiteNumber(rows[i].cost) * 1_000_000);
    const entry: ModelGroupUsage = {
      group: group,
      messages: finiteNumber(rows[i].messages),
      input_tokens: finiteNumber(rows[i].input),
      output_tokens: finiteNumber(rows[i].output),
      cache_read_tokens: finiteNumber(rows[i].cache_read),
      cache_write_tokens: finiteNumber(rows[i].cache_write),
      cost_micros: costMicros,
    };
    if (costMicros > 0) entry.spend_cents = Math.round(costMicros / 10_000);
    if (group === DEEPSEEK_GROUP && balance != null) entry.spend_remaining_cents = balance;
    out.push(entry);
  }
  if (balance != null && !out.some(entry => entry.group === DEEPSEEK_GROUP)) {
    out.push({
      group: DEEPSEEK_GROUP,
      messages: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_micros: 0,
      spend_remaining_cents: balance,
    });
  }
  return out;
}

const BALANCE_TTL_MS = 60_000;
const BALANCE_TIMEOUT_MS = 4000;
let balanceCache: { atMs: number; cents: number | null } | null = null;
let balanceRequestGeneration = 0;

function* readDeepseekBalance(): HostIoSteps<number | null> {
  if (balanceCache && host.unixNowMs() - balanceCache.atMs < BALANCE_TTL_MS) return balanceCache.cents;
  const generation = ++balanceRequestGeneration;
  let response: import("@codeterm/plugin-sdk").FetchResult | null = null;
  try { response = yield* host.io.fetch(deepseekBalanceRequest()); } catch { /* An unavailable balance stays unknown. */ }
  const cents = balanceCentsFrom(response);
  if (generation === balanceRequestGeneration) balanceCache = { atMs: host.unixNowMs(), cents };
  return cents;
}

function deepseekBalanceRequest(): FetchOpts {
  return {
    url: "https://api.deepseek.com/user/balance",
    method: "GET",
    timeoutMs: BALANCE_TIMEOUT_MS,
    credential: {
      id: "opencodeAuth",
      headers: { Authorization: "Bearer {deepseekKey}" },
    },
  };
}

function balanceCentsFrom(response: { status?: number; body?: string } | null): number | null {
  if (!response || response.status !== 200 || typeof response.body !== "string") return null;
  const body = safeJson(response.body) as
    | { balance_infos?: Array<{ currency?: string; total_balance?: string }> }
    | null;
  const infos = body && Array.isArray(body.balance_infos) ? body.balance_infos : [];
  // The spend snapshot renders USD amounts.
  const total = infos.find(info => info?.currency === "USD")?.total_balance;
  if (typeof total !== "string" || !/^-?\d+(?:\.\d+)?$/.test(total)) return null;
  const cents = Math.round(Number(total) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

// Utility functions
export function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function safeJson(s: string | undefined): unknown {
  try { return JSON.parse(String(s || "null")); } catch (_) { return null; }
}

export function normalizeSessionDirectory(value: unknown): string {
  let normalized = String(value || "");
  if (host.platform() === "windows") {
    normalized = normalized.replace(/\\/g, "/");
    while (normalized.length > 1 && normalized.endsWith("/") && !/^[a-z]:\/$/i.test(normalized)) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

export function parseStructuredCursor(cursor?: string | null): [number, string[]] | null {
  if (cursor == null) return [0, []];
  const parsed = safeJson(cursor || "");
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  if (typeof parsed[0] !== "number" || !Number.isSafeInteger(parsed[0]) || parsed[0] < 0) return null;
  if (!Array.isArray(parsed[1]) || !parsed[1].every((id) => typeof id === "string" && id.length > 0)) return null;
  const ts = parsed[0];
  const ids = parsed[1] as string[];
  return [ts, ids];
}

// Display names
export function displayNameFromId(id: string): string {
  const slash = id.split("/");
  const provider = slash.length > 1 ? slash[0] : "";
  const leaf = slash[slash.length - 1] || id;
  const words = prettyLeaf(leaf);
  if (provider.toLowerCase() === "opencode") return "OpenCode Zen " + words;
  return words;
}

export function prettyLeaf(leaf: string): string {
  const parts = leaf.split("-").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (/^\d+$/.test(p) && out.length && /\d$/.test(out[out.length - 1])) {
      out[out.length - 1] = out[out.length - 1] + "." + p;
    } else {
      out.push(capitalizeToken(p));
    }
  }
  return out.join(" ");
}

export function capitalizeToken(token: string): string {
  if (!token) return token;
  if (token === "gpt") return "GPT";
  if (token === "ai") return "AI";
  return token.charAt(0).toUpperCase() + token.substring(1);
}

// Message and tool conversion
export function partToChatMsg(part: OpencodePart, role: string, id: string, tsMs: number): unknown {
  const timestamp = String(tsMs);
  const type = part && part.type;
  if (type === "text") {
    const txt = (part.text || "");
    if (!txt.trim()) return null;
    return { id: id, type: role === "user" ? "user" : "assistant", content: txt, timestamp: timestamp };
  }
  if (type === "reasoning") {
    const rtxt = (part.text || "");
    if (!rtxt.trim()) return null;
    return { id: id, type: "thinking", content: rtxt, timestamp: timestamp };
  }
  if (type === "tool") {
    const tool = part.tool || "tool";
    const state = part.state || {};
    const canonical = canonicalToolFields(tool, state.input);
    const diffs = toolFileDiffs(part);
    const out: Record<string, unknown> = {
      id: id, type: "tool_call", content: "", timestamp: timestamp, toolName: tool,
      toolKind: canonical.kind,
      toolSummary: canonical.summary,
      toolDetail: canonical.detail,
      toolEdits: canonical.edits,
      fileDiffs: diffs,
      toolId: part.callID,
      toolError: state.status === "error" ? true : state.status === "completed" ? false : undefined,
    };
    if (state.input !== undefined) out.toolInput = state.input;
    const metadata = state.metadata && typeof state.metadata === "object" ? state.metadata as Record<string, unknown> : {};
    // A running tool streams its output and title through metadata before its final output exists.
    if (typeof state.output === "string") out.toolResult = state.output;
    else if (state.status === "running" && typeof metadata.output === "string") out.toolResult = metadata.output;
    if (typeof state.title === "string" && state.title.trim()) out.toolTitle = state.title.trim();
    if (tool.toLowerCase() === "task") {
      const agent = taskAgentFields(part);
      out.toolKind = "agent";
      out.toolSummary = agent.summary;
      out.toolInput = agent.input;
    }
    return out;
  }
  return null;
}

export function toolFileDiffs(part: OpencodePart): FileDiff[] {
  const state = part.state ?? {};
  if (part.type !== "tool" || state.status !== "completed") return [];
  const input = state.input && typeof state.input === "object" ? state.input as Record<string, unknown> : {};
  const path = String(input.filePath ?? input.file_path ?? input.path ?? "");
  const edits = extractCanonicalEdits(input);
  let metadata = state.metadata && typeof state.metadata === "object" ? state.metadata as Record<string, unknown> : {};
  const hasFiles = Array.isArray(metadata.files) && metadata.files.some((file) => file && typeof file === "object" && Object.keys(file).length > 0);
  const hasFileDiff = metadata.filediff !== null && typeof metadata.filediff === "object" && Object.keys(metadata.filediff).length > 0;
  if (part.tool?.toLowerCase() === "apply_patch" && typeof metadata.diff !== "string" && typeof metadata.patch !== "string" && !hasFiles && !hasFileDiff) {
    const patch = typeof input.patch === "string" ? input.patch : typeof input.input === "string" ? input.input : "";
    if (patch) metadata = { ...metadata, patch };
  }
  const content = Array.isArray(state.content) ? state.content[0] : undefined;
  const contentText = content && typeof content === "object" && !Array.isArray(content)
    ? (content as Record<string, unknown>).text : undefined;
  const result = typeof state.output === "string" ? state.output : typeof contentText === "string" ? contentText : "";
  const creationConfirmed = metadata.exists === false
    || (metadata.exists === undefined && /^Created file successfully(?::|$)/i.test(result.trim()));
  const creation = part.tool === "write" && creationConfirmed && typeof input.content === "string"
    ? [{ path, old: "", new: input.content }] : [];
  const diffs = opencodeFileDiffs(path, [...edits, ...creation], metadata);
  if (creation.length) {
    if (!diffs.length && path) diffs.push(fileDiffFromEdit(creation[0]));
    diffs.forEach((diff) => { diff.kind = "add"; });
  }
  return diffs;
}

export function canonicalToolFields(name: string, input: unknown): CanonicalToolFields {
  const tool = String(name || "").trim();
  const value = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const text = (key: string): string => typeof value[key] === "string" ? value[key] as string : "";
  const command = text("command") || text("cmd");
  const path = text("file_path") || text("filePath") || text("path");
  const pattern = text("pattern");
  const edits = extractCanonicalEdits(value);
  const lower = tool.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "exec" || lower === "run") {
    return { kind: "command", summary: cleanToolText(command, "Command"), detail: command, edits: [] };
  }
  if (lower === "apply_patch") {
    const patch = text("patch") || text("input");
    const paths = opencodeFileDiffs("", [], { patch }).map((diff) => diff.path).filter(Boolean);
    const summary = paths.length ? paths.join("\n") : "Apply patch";
    return { kind: "edit", summary, detail: summary, edits: [] };
  }
  if (lower === "edit" || lower === "multiedit" || lower === "write") {
    return { kind: "edit", summary: path || "File edit", detail: path, edits: edits };
  }
  if (lower === "read") {
    return { kind: "read", summary: path || "Read file", detail: path, edits: [] };
  }
  if (lower === "glob" || lower === "grep" || lower === "search") {
    return { kind: "search", summary: cleanToolText(pattern || path, "Search"), detail: pattern || path, edits: [] };
  }
  if (lower === "webfetch") {
    const url = text("url");
    return { kind: "fetch", summary: cleanToolText(url, "Fetch URL"), detail: url, edits: [] };
  }
  if (lower === "todoread" || lower === "todowrite" || lower === "question") {
    const summary = lower === "todoread" ? "Read tasks" : lower === "question" ? "Ask question" : "Update tasks";
    return { kind: "task", summary, detail: "", edits: [] };
  }
  if (lower === "skill") {
    const name = text("name") || text("skill");
    const directory = text("dir");
    const summary = cleanToolText(name || directory, "Read skill");
    return { kind: "read", summary, detail: directory || name || "", edits: [] };
  }
  return { kind: "generic", summary: cleanToolText(tool, "Tool"), detail: tool, edits: edits };
}

export function extractCanonicalEdits(input: Record<string, unknown>): Array<{ path: string; old: string; new: string }> {
  const parentPath = typeof input.file_path === "string" ? input.file_path : typeof input.filePath === "string" ? input.filePath : typeof input.path === "string" ? input.path : "";
  const pair = (value: unknown, fallbackPath: string): { path: string; old: string; new: string } | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    const oldValue = typeof item.old_string === "string" ? item.old_string : item.oldString;
    const newValue = typeof item.new_string === "string" ? item.new_string : item.newString;
    if (typeof oldValue !== "string" && typeof newValue !== "string") return null;
    const path = typeof item.file_path === "string" ? item.file_path : typeof item.filePath === "string" ? item.filePath : typeof item.path === "string" ? item.path : fallbackPath;
    return { path: path, old: typeof oldValue === "string" ? oldValue : "", new: typeof newValue === "string" ? newValue : "" };
  };
  if (Array.isArray(input.edits)) return input.edits.map((edit) => pair(edit, parentPath)).filter((e): e is { path: string; old: string; new: string } => e !== null);
  const single = pair(input, parentPath);
  return single ? [single] : [];
}

export function cleanToolText(value: string, fallback: string): string {
  const text = String(value || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!text) return fallback;
  return text.length > 120 ? text.slice(0, 117) + "..." : text;
}

// Config and path helpers
export function opencodeDbPath(): string | null {
  const windows = host.platform() === "windows";
  const sep = windows ? "\\" : "/";
  const configuredDb = host.envGet("OPENCODE_DB");
  if (configuredDb === ":memory:") return null;
  if (configuredDb) {
    const absolute = windows
      ? /^[A-Za-z]:[\\/]|^[\\/]{1,2}/.test(configuredDb)
      : configuredDb.startsWith("/");
    if (absolute) return configuredDb;
  }
  const base = host.envGet("XDG_DATA_HOME") || host.expandHome("~/.local/share");
  if (!base) return null;
  const dataDir = base + sep + "opencode";
  return configuredDb ? dataDir + sep + configuredDb : dataDir + sep + "opencode.db";
}

export function opencodeSessionRecord(row: OpencodeSessionRow, db: string): unknown {
  return {
    sessionId: row.id,
    provider: "opencode",
    projectPath: typeof row.directory === "string" && row.directory ? row.directory : null,
    title: typeof row.title === "string" && row.title ? row.title : null,
    summary: null,
    filePath: db,
    createdTs: typeof row.time_created === "number" ? Math.floor(row.time_created / 1000) : null,
    modifiedTs: typeof row.time_updated === "number" ? Math.floor(row.time_updated / 1000) : null,
  };
}

export function opencodeConfigDir(): string | null {
  const override = host.envGet("OPENCODE_CONFIG_DIR");
  if (override) return override;
  const xdg = host.envGet("XDG_CONFIG_HOME");
  if (xdg) return xdg + (host.platform() === "windows" ? "\\" : "/") + "opencode";
  return host.expandHome("~/.config/opencode");
}

export function opencodeConfigPath(): string | null {
  const override = host.envGet("OPENCODE_CONFIG");
  if (override) return override;
  const dir = opencodeConfigDir();
  if (!dir) return null;
  const sep = host.platform() === "windows" ? "\\" : "/";
  return dir + sep + "opencode.json";
}

const CODETERM_OPENCODE_PLUGIN_FILE = "codeterm-session-binding.js";

export function opencodeBindingPluginPath(): string | null {
  const dir = opencodeConfigDir();
  if (!dir) return null;
  const sep = host.platform() === "windows" ? "\\" : "/";
  return dir + sep + CODETERM_OPENCODE_PLUGIN_FILE;
}

export function opencodePluginEntry(): string | null {
  const path = opencodeBindingPluginPath();
  return path ? path.replace(/\\/g, "/") : null;
}

export function opencodePluginEntryMatches(entry: unknown, target: string | null): boolean {
  if (!target) return false;
  let value: string | null = null;
  if (typeof entry === "string") value = entry;
  else if (Array.isArray(entry) && typeof entry[0] === "string") value = entry[0];
  if (!value) return false;
  return value.replace(/\\/g, "/") === target;
}

export function isCurrentOpencodeBindingPluginSource(text: string): boolean {
  const currentHeader = "// " + CODETERM_OPENCODE_PLUGIN_MARKER;
  const hasCurrentHeader = text.startsWith(currentHeader + "\n")
    || text.startsWith(currentHeader + "\r\n");
  const required = [
    "CODETERM_API_URL",
    "CODETERM_API_TOKEN",
    "CODETERM_SESSION_BINDING_NONCE",
    "CODETERM_TAB_ID",
    "/api/tabs/",
    "x-codeterm-binding-nonce",
    "authorization",
    "sessionID === lastReported",
  ];
  return hasCurrentHeader
    && required.every((value) => text.includes(value))
    && !/CODETERM_API_PORT|FALLBACK_PORT|127\.0\.0\.1|localhost|:\d{2,5}/i.test(text);
}

export function ownsOpencodeBindingPluginSource(text: string): boolean {
  const header = "// " + CODETERM_OPENCODE_PLUGIN_OWNERSHIP_PREFIX;
  return text.startsWith(header) && /^\d+(?:\r?\n|$)/.test(text.slice(header.length));
}

export function opencodeBindingPluginSource(): string {
  return [
    "// " + CODETERM_OPENCODE_PLUGIN_MARKER,
    "const PROVIDER_ID = \"opencode\";",
    "let lastReported = null;",
    "",
    "function endpoint(event = \"session_start\") {",
    "  const tab = process.env.CODETERM_TAB_ID;",
    "  const token = process.env.CODETERM_API_TOKEN;",
    "  const nonce = process.env.CODETERM_SESSION_BINDING_NONCE;",
    "  if (!tab) return null;",
    "  if (!token || !nonce || !process.env.CODETERM_API_URL) return null;",
    "  const base = process.env.CODETERM_API_URL.replace(/\\/+$/, \"\");",
    "  return `${base}/api/tabs/${encodeURIComponent(tab)}/hook/${event}`;",
    "}",
    "",
    "function normalizeSessionID(value) {",
    "  return typeof value === \"string\" && value.startsWith(\"ses_\") ? value : null;",
    "}",
    "",
    "function firstSessionID(...values) {",
    "  for (const value of values) {",
    "    const sessionID = normalizeSessionID(value);",
    "    if (sessionID) return sessionID;",
    "  }",
    "  return null;",
    "}",
    "",
    "async function report(sessionID, source, directory, signal) {",
    "  sessionID = normalizeSessionID(sessionID);",
    "  if (!sessionID) return false;",
    "  if (sessionID === lastReported) return true;",
    "  const url = endpoint();",
    "  if (!url) return false;",
    "  const headers = {",
    "    \"content-type\": \"application/json\",",
    "    \"x-codeterm-agent-provider\": PROVIDER_ID,",
    "    \"x-codeterm-binding-nonce\": process.env.CODETERM_SESSION_BINDING_NONCE,",
    "    authorization: `Bearer ${process.env.CODETERM_API_TOKEN}`,",
    "  };",
    "  const delivered = await fetch(url, {",
    "    method: \"POST\",",
    "    headers,",
    "    signal,",
    "    body: JSON.stringify({",
    "      provider_id: PROVIDER_ID,",
    "      session_id: sessionID,",
    "      source,",
    "      cwd: directory || process.cwd(),",
    "    }),",
    "  }).then((response) => response.ok, () => false);",
    "  if (delivered) lastReported = sessionID;",
    "  return delivered;",
    "}",
    "",
    "function eventSessionID(event) {",
    "  const p = event?.properties || {};",
    "  return firstSessionID(",
    "    p.sessionID,",
    "    p.session_id,",
    "    p.session?.id,",
    "    p.info?.sessionID,",
    "    p.info?.session_id,",
    "    p.message?.sessionID,",
    "    p.message?.session_id,",
    "    p.part?.sessionID,",
    "    p.part?.session_id,",
    "    event?.sessionID,",
    "    event?.session_id,",
    "    p.info?.id",
    "  );",
    "}",
    "",
    "function eventDirectory(event, fallback) {",
    "  return (",
    "    event?.properties?.info?.directory ||",
    "    event?.properties?.session?.directory ||",
    "    event?.properties?.directory ||",
    "    fallback",
    "  );",
    "}",
    "",
    "function resumedSessionID(argv) {",
    "  for (let i = 0; i < argv.length; i++) {",
    "    if (argv[i] === \"--session\") return normalizeSessionID(argv[i + 1]);",
    "    if (typeof argv[i] === \"string\" && argv[i].startsWith(\"--session=\")) return normalizeSessionID(argv[i].slice(10));",
    "  }",
    "  return null;",
    "}",
    "",
    "async function reportProviderEvent(event, directory) {",
    "  const sessionID = eventSessionID(event);",
    "  if (sessionID !== lastReported) return;",
    "  const url = endpoint(\"provider_event\");",
    "  if (!url) return;",
    "  await fetch(url, {",
    "    method: \"POST\",",
    "    headers: {",
    "      \"content-type\": \"application/json\",",
    "      \"x-codeterm-agent-provider\": PROVIDER_ID,",
    "      \"x-codeterm-binding-nonce\": process.env.CODETERM_SESSION_BINDING_NONCE,",
    "      authorization: `Bearer ${process.env.CODETERM_API_TOKEN}`,",
    "    },",
    "    body: JSON.stringify({ session_id: sessionID, event }),",
    "  }).catch(() => null);",
    "}",
    "",
    ...bindingModelSwitchSource(),
    "export default async function CodeTermSessionBindingPlugin({ directory, client }) {",
    "  const resumed = normalizeSessionID(process.env.CODETERM_RESUME_SESSION_ID) || resumedSessionID(process.argv || []);",
    "  const startupBinding = (async () => {",
    "    if (!resumed || !client?.session?.get) return;",
    "    const result = await client.session.get({ path: { id: resumed } }).catch(() => null);",
    "    const session = result?.data || result;",
    "    if (session?.id === resumed) await report(resumed, \"session.get\", session.directory || directory);",
    "  })().catch(() => null);",
    "  return {",
    "    async event({ event }) {",
    "      await startupBinding;",
    "      if ((event?.type === \"message.updated\" && event?.properties?.info?.role === \"assistant\" && event?.properties?.info?.error?.name === \"APIError\") || event?.type === \"session.error\" || event?.type === \"session.idle\" || (event?.type === \"session.status\" && event?.properties?.status?.type === \"busy\")) {",
    "        await reportProviderEvent(event, directory);",
    "        return;",
    "      }",
    "      if (",
    "        event?.type === \"session.created\" ||",
    "        event?.type === \"session.updated\" ||",
    "        event?.type === \"tui.session.select\" ||",
    "        event?.type === \"message.updated\" ||",
    "        event?.type === \"message.part.updated\"",
    "      ) {",
    "        await report(eventSessionID(event), event.type, eventDirectory(event, directory));",
    "      }",
    "    },",
    "    async \"chat.message\"(input, output) {",
    "      await report(input?.sessionID, \"chat.message\", directory, AbortSignal.timeout(200));",
    "      try {",
    "        await applyTurnModel(input, output, AbortSignal.timeout(200));",
    "      } catch (error) {",
    "        if (!controlsWarningReported) {",
    "          controlsWarningReported = true;",
    "          console.warn(\"CodeTerm model switch did not apply; continuing on the current model. Pending selection is retained.\", error?.message || error);",
    "        }",
    "      }",
    "    },",
    "    async \"tool.execute.before\"(input) {",
    "      await report(input?.sessionID, \"tool.execute.before\", directory);",
    "    },",
    "    async \"shell.env\"(input, output) {",
    "      await report(input?.sessionID, \"shell.env\", input?.cwd || directory);",
    "      return output;",
    "    },",
    "  };",
    "}",
    "",
  ].join("\n");
}

export function* scanMessagesForModel(db: string, sql: string, params: unknown[]): HostIoSteps<string | null> {
  const rows = (yield* host.io.fs.sqliteQuery<{ data?: string }>(db, sql, params));
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i].data;
    if (!raw) continue;
    try {
      const model = sessionModelIdentity(JSON.parse(raw));
      if (model) return model;
    } catch (_) {
    }
  }
  return null;
}

export function* scanMessagesForQualifiedModel(db: string, sessionId: string): HostIoSteps<string | null> {
  try {
    const rows = (yield* host.io.fs.sqliteQuery<{ data?: string }>(db, "SELECT data FROM message WHERE session_id = ?1 AND octet_length(data) <= ?2 " +
        "ORDER BY time_created DESC LIMIT 20", [sessionId, ASSISTANT_MESSAGE_MAX_BYTES]));
    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i].data;
      if (!raw) continue;
      try {
        const model = sessionModelIdentity(JSON.parse(raw));
        if (model) return model;
      } catch (_) {
      }
    }
  } catch (_) {
  }
  return null;
}

export function* scanSessionDirectory(db: string, sessionId: string): HostIoSteps<string | null> {
  try {
    const rows = (yield* host.io.fs.sqliteQuery<{ id?: string; directory?: string }>(db, "SELECT id, directory FROM session WHERE id = ?1 LIMIT 1", [sessionId]));
    const session = rows.find((row) => row.id === sessionId);
    return typeof session?.directory === "string" && session.directory.trim()
      ? session.directory
      : null;
  } catch (_) {
    return null;
  }
}

export function* scanSessionModel(db: string, sessionId: string): HostIoSteps<string | null> {
  const rows = (yield* host.io.fs.sqliteQuery<{ id?: string; model?: string }>(db, "SELECT id, model FROM session WHERE id = ?1 AND octet_length(model) <= ?2 LIMIT 1", [sessionId, MESSAGE_ROLE_MAX_BYTES]));
  const session = rows.find((row) => row.id === sessionId);
  const model = session?.model ? safeJson(session.model) as { providerID?: unknown; id?: unknown } | null : null;
  return sessionModelIdentity({ role: "assistant", providerID: model?.providerID, modelID: model?.id });
}

export function sessionModelIdentity(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const message = value as {
    role?: string;
    type?: string;
    providerID?: unknown;
    modelID?: unknown;
    model?: { providerID?: unknown; id?: unknown; modelID?: unknown };
  };
  if (message.role === "assistant" && typeof message.modelID === "string") {
    const provider = typeof message.providerID === "string" ? message.providerID.trim() : "";
    const model = message.modelID.trim();
    if (!model) return null;
    if (isModelId(model)) return model;
    return provider && isModelId(`${provider}/${model}`) ? `${provider}/${model}` : null;
  }
  const nested = message.model && typeof message.model === "object" ? message.model : null;
  const isAssistant = message.role === "assistant" || message.type === "assistant";
  if (isAssistant && nested) {
    const rawModel = typeof nested.id === "string"
      ? nested.id
      : typeof nested.modelID === "string"
        ? nested.modelID
        : "";
    const model = rawModel.trim();
    if (!model) return null;
    if (isModelId(model)) return model;
    const provider = typeof nested.providerID === "string" ? nested.providerID.trim() : "";
    return provider && isModelId(`${provider}/${model}`) ? `${provider}/${model}` : null;
  }
  return null;
}
