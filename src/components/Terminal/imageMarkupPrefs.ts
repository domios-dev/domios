import {
  clampMarkupSize,
  DEFAULT_MARKUP_COLOR,
  DEFAULT_TOOL_SIZES,
  MAX_RECENT_COLORS,
  normalizeHexColor,
  recordRecentColor,
  type DrawingTool,
} from "./imageMarkupModel";

const STORAGE_KEY = "domios:image-markup-prefs";
const ALL_TOOLS: readonly DrawingTool[] = [
  "pen",
  "marker",
  "brush",
  "eraser",
  "arrow",
  "rectangle",
  "text",
];
const VALID_TOOLS: ReadonlySet<string> = new Set<string>(ALL_TOOLS);

export interface ImageMarkupPrefs {
  tool: DrawingTool;
  color: string;
  sizes: Record<DrawingTool, number>;
  recentColors: readonly string[];
}

export const DEFAULT_MARKUP_PREFS: ImageMarkupPrefs = {
  tool: "pen",
  color: DEFAULT_MARKUP_COLOR,
  sizes: { ...DEFAULT_TOOL_SIZES },
  recentColors: [],
};

function readStorage(storage?: Pick<Storage, "getItem">): string | null {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    return target?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(value: string, storage?: Pick<Storage, "setItem">): void {
  try {
    const target = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
    target?.setItem(STORAGE_KEY, value);
  } catch {
    // Private browsing or full quota falls back to in-memory session state.
  }
}

function normalizeSizes(raw: unknown): Record<DrawingTool, number> {
  const sizes: Record<DrawingTool, number> = { ...DEFAULT_TOOL_SIZES };
  if (!raw || typeof raw !== "object") return sizes;
  const record = raw as Record<string, unknown>;
  for (const tool of ALL_TOOLS) {
    const value = record[tool];
    if (typeof value === "number" && Number.isFinite(value)) {
      sizes[tool] = clampMarkupSize(value);
    }
  }
  return sizes;
}

export function loadImageMarkupPrefs(storage?: Pick<Storage, "getItem">): ImageMarkupPrefs {
  const raw = readStorage(storage);
  if (!raw) return { ...DEFAULT_MARKUP_PREFS, sizes: { ...DEFAULT_TOOL_SIZES } };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_MARKUP_PREFS, sizes: { ...DEFAULT_TOOL_SIZES } };
    }
    const record = parsed as Record<string, unknown>;
    const tool: DrawingTool = typeof record.tool === "string" && VALID_TOOLS.has(record.tool)
      ? (record.tool as DrawingTool)
      : DEFAULT_MARKUP_PREFS.tool;
    const color = typeof record.color === "string"
      ? (normalizeHexColor(record.color) ?? DEFAULT_MARKUP_PREFS.color)
      : DEFAULT_MARKUP_PREFS.color;
    const sizes = normalizeSizes(record.sizes);
    const recentColors: string[] = [];
    if (Array.isArray(record.recentColors)) {
      for (const entry of record.recentColors) {
        if (typeof entry !== "string") continue;
        const clean = normalizeHexColor(entry);
        if (clean && !recentColors.includes(clean)) recentColors.push(clean);
        if (recentColors.length >= MAX_RECENT_COLORS) break;
      }
    }
    return { tool, color, sizes, recentColors };
  } catch {
    return { ...DEFAULT_MARKUP_PREFS, sizes: { ...DEFAULT_TOOL_SIZES } };
  }
}

export function saveImageMarkupPrefs(prefs: ImageMarkupPrefs, storage?: Pick<Storage, "setItem">): void {
  const payload: ImageMarkupPrefs = {
    tool: VALID_TOOLS.has(prefs.tool) ? prefs.tool : DEFAULT_MARKUP_PREFS.tool,
    color: normalizeHexColor(prefs.color) ?? DEFAULT_MARKUP_PREFS.color,
    sizes: normalizeSizes(prefs.sizes),
    recentColors: prefs.recentColors
      .map((entry) => normalizeHexColor(entry))
      .filter((entry): entry is string => entry !== null)
      .slice(0, MAX_RECENT_COLORS),
  };
  writeStorage(JSON.stringify(payload), storage);
}

export function withRecentColor(prefs: ImageMarkupPrefs, color: string): ImageMarkupPrefs {
  const clean = normalizeHexColor(color);
  if (!clean) return prefs;
  return {
    ...prefs,
    color: clean,
    recentColors: recordRecentColor(prefs.recentColors, clean),
  };
}

export function withToolSize(prefs: ImageMarkupPrefs, tool: DrawingTool, size: number): ImageMarkupPrefs {
  return {
    ...prefs,
    sizes: {
      ...prefs.sizes,
      [tool]: clampMarkupSize(size),
    },
  };
}
