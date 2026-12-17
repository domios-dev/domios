import { sharedCacheBudget } from "./cacheBudget";

export const MERMAID_RENDER_LENGTH_LIMIT = 120_000;
const MERMAID_CLEANUP_PASSES = 2;
const MERMAID_CDN_URL = "https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.min.js";
const MERMAID_RENDER_CACHE_LIMIT = 64;
const MERMAID_RENDER_MAX_ENTRY_CHARS = 250_000;
const MERMAID_BLOCK_GUARDS = [
  "flowchart",
  "graph",
  "sequenceDiagram",
  "stateDiagram",
  "stateDiagram-v2",
  "gantt",
  "classDiagram",
  "erDiagram",
  "mindmap",
  "journey",
  "pie",
  "gitGraph",
  "quadrantChart",
  "timeline",
  "packet",
  "kanban",
];

export type MermaidThemeMode = "dark" | "light";

let mermaidLoadPromise: Promise<void> | null = null;
let mermaidInitializedTheme: MermaidThemeMode | null = null;
type CachedMermaidRender = {
  svg: string | null;
  error?: string;
  sourceId?: string;
};
const mermaidRenderCache = new Map<string, { value: CachedMermaidRender; chars: number; tick: number }>();
let mermaidRenderCacheChars = 0;

function removeMermaidEntry(key: string): number {
  const entry = mermaidRenderCache.get(key);
  if (!entry) return 0;
  mermaidRenderCacheChars -= entry.chars;
  mermaidRenderCache.delete(key);
  sharedCacheBudget.release(entry.chars);
  return entry.chars;
}

sharedCacheBudget.register({
  name: "mermaid",
  oldestTick: () => mermaidRenderCache.values().next().value?.tick ?? Infinity,
  evictOldest: () => {
    const oldest = mermaidRenderCache.keys().next().value;
    return oldest === undefined ? 0 : removeMermaidEntry(oldest);
  },
  chars: () => mermaidRenderCacheChars,
  clear: () => {
    if (mermaidRenderCacheChars > 0) sharedCacheBudget.release(mermaidRenderCacheChars);
    mermaidRenderCache.clear();
    mermaidRenderCacheChars = 0;
  },
});

function mermaidCacheKey(source: string, theme: MermaidThemeMode): string {
  return `${theme}\u0000${source}`;
}

export function detectMermaidTheme(element?: Element | null): MermaidThemeMode {
  if (typeof document === "undefined") return "dark";
  const scoped = element?.closest?.("[data-theme]")?.getAttribute("data-theme");
  if (scoped === "light" || scoped === "dark") return scoped;
  const rootTheme = document.documentElement.dataset.ctTheme;
  if (rootTheme === "light" || rootTheme === "dark") return rootTheme;
  if (typeof getComputedStyle === "function") {
    const scheme = getComputedStyle(document.documentElement).colorScheme;
    if (scheme.includes("light") && !scheme.includes("dark")) return "light";
  }
  return "dark";
}

export function getCachedMermaidRender(source: string, theme: MermaidThemeMode = "dark") {
  const key = mermaidCacheKey(source, theme);
  const hit = mermaidRenderCache.get(key);
  if (!hit) return undefined;
  hit.tick = sharedCacheBudget.nextTick();
  mermaidRenderCache.delete(key);
  mermaidRenderCache.set(key, hit);
  return hit.value;
}

export function setCachedMermaidRender(
  source: string,
  value: CachedMermaidRender,
  theme: MermaidThemeMode = "dark",
) {
  const key = mermaidCacheKey(source, theme);
  removeMermaidEntry(key);
  const chars = source.length + (value.svg?.length ?? 0) + (value.error?.length ?? 0);
  if (chars > MERMAID_RENDER_MAX_ENTRY_CHARS) return;
  mermaidRenderCache.set(key, { value, chars, tick: sharedCacheBudget.nextTick() });
  mermaidRenderCacheChars += chars;
  sharedCacheBudget.charge(chars);
  while (mermaidRenderCache.size > MERMAID_RENDER_CACHE_LIMIT) {
    const oldest = mermaidRenderCache.keys().next();
    if (oldest.done) break;
    removeMermaidEntry(oldest.value);
  }
}

export function remapMermaidSvgSourceId(svg: string, from: string, to: string) {
  if (!from || !to || from === to) {
    return svg;
  }
  return svg.split(from).join(to);
}

export function removeMermaidRenderArtifacts(sourceId: string) {
  if (typeof document === "undefined") {
    return;
  }
  const tempIdPrefix = `d${sourceId}`;
  const elements = Array.from(document.body.querySelectorAll<HTMLElement>("[id]"));
  for (const element of elements) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    const isOwnTempNode = element.id === tempIdPrefix || element.id.startsWith(tempIdPrefix);
    if (isOwnTempNode) {
      element.remove();
    }
  }
}

export function ensureMermaidLoaded(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }
  if ((window as { mermaid?: unknown }).mermaid) {
    return Promise.resolve();
  }
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>('script[data-ct-mermaid="1"]');
      if (existing) {
        if (existing.dataset.loaded === "1") {
          resolve();
          return;
        }
        existing.addEventListener("load", () => {
          existing.dataset.loaded = "1";
          resolve();
        }, { once: true });
        existing.addEventListener("error", () => {
          mermaidLoadPromise = null;
          reject(new Error("Failed to load mermaid script"));
        }, { once: true });
        return;
      }

      const script = document.createElement("script");
      script.src = MERMAID_CDN_URL;
      script.async = true;
      script.dataset.ctMermaid = "1";
      script.onload = () => {
        script.dataset.loaded = "1";
        resolve();
      };
      script.onerror = () => {
        mermaidLoadPromise = null;
        reject(new Error("Failed to load mermaid script"));
      };
      document.head.appendChild(script);
    });
  }
  return mermaidLoadPromise;
}

export function ensureMermaidInitialized(theme: MermaidThemeMode = detectMermaidTheme()) {
  if (typeof window === "undefined") return false;
  const mermaid = (window as { mermaid?: { initialize?: (...args: unknown[]) => unknown; render?: (...args: unknown[]) => unknown } }).mermaid;
  if (!mermaid) return false;
  if (mermaidInitializedTheme === theme) return true;
  // Rendered SVG is injected via innerHTML, so label sanitization must stay on.
  mermaid.initialize?.({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : "neutral",
    themeVariables: theme === "dark"
      ? {
          darkMode: true,
          background: "transparent",
          fontFamily: "var(--ct-font-ui, system-ui, sans-serif)",
          primaryColor: "#1e293b",
          primaryTextColor: "#e6edf3",
          primaryBorderColor: "#475569",
          secondaryColor: "#161b22",
          secondaryTextColor: "#e6edf3",
          secondaryBorderColor: "#30363d",
          tertiaryColor: "#0f172a",
          tertiaryTextColor: "#e6edf3",
          lineColor: "#94a3b8",
          textColor: "#e6edf3",
          mainBkg: "#1e293b",
          nodeBorder: "#475569",
          clusterBkg: "#161b22",
          clusterBorder: "#30363d",
          edgeLabelBackground: "#0d1117",
          actorBkg: "#1e293b",
          actorBorder: "#475569",
          actorTextColor: "#e6edf3",
          actorLineColor: "#64748b",
          signalColor: "#cbd5e1",
          signalTextColor: "#e6edf3",
          labelBoxBkgColor: "#1e293b",
          labelBoxBorderColor: "#475569",
          labelTextColor: "#e6edf3",
          loopTextColor: "#e6edf3",
          noteBkgColor: "#1e293b",
          noteTextColor: "#e6edf3",
          noteBorderColor: "#475569",
        }
      : {
          darkMode: false,
          background: "transparent",
          fontFamily: "var(--ct-font-ui, system-ui, sans-serif)",
          primaryColor: "#f1f5f9",
          primaryTextColor: "#0f172a",
          primaryBorderColor: "#94a3b8",
          lineColor: "#475569",
          textColor: "#0f172a",
          actorBkg: "#f1f5f9",
          actorBorder: "#94a3b8",
          actorTextColor: "#0f172a",
          actorLineColor: "#94a3b8",
          signalColor: "#334155",
          signalTextColor: "#0f172a",
          labelTextColor: "#0f172a",
          edgeLabelBackground: "#ffffff",
        },
  });
  mermaidInitializedTheme = theme;
  return true;
}

export function looksLikeMermaidSource(text: string): boolean {
  const lines = text.split("\n");
  const firstNonEmptyIndex = lines.findIndex((line) => line.trim() !== "");
  if (firstNonEmptyIndex < 0 || lines.length < 2) {
    return false;
  }

  const isDiagramStart = (line: string) => MERMAID_BLOCK_GUARDS.some((keyword) => {
    const token = line.trim();
    return token === keyword || token.startsWith(`${keyword} `) || token.startsWith(`${keyword}\t`);
  });

  const firstLine = lines[firstNonEmptyIndex].trim();
  if (firstLine === "---") {
    const closingIndex = lines.findIndex((line, index) => index > firstNonEmptyIndex && line.trim() === "---");
    if (closingIndex < 0) return false;
    const diagramIndex = lines.findIndex((line, index) => index > closingIndex && line.trim() !== "");
    return diagramIndex >= 0 && isDiagramStart(lines[diagramIndex]);
  }

  return isDiagramStart(lines[firstNonEmptyIndex]);
}

function stripMermaidWrapper(text: string): string {
  let value = text.trim();
  for (let i = 0; i < MERMAID_CLEANUP_PASSES; i += 1) {
    const match = value.match(/^\s*```[a-z0-9+#-]*\s*\n([\s\S]*?)\n\s*```\s*$/i);
    if (!match) {
      break;
    }
    value = match[1];
  }
  return value.trim();
}

function stripMermaidLeadingMarker(text: string): string {
  const lines = text.split("\n");
  if (!lines.length) {
    return text;
  }
  const firstLine = lines[0].trim().toLowerCase();
  if (firstLine === "mermaid" || firstLine === "mmd") {
    lines.shift();
  }
  while (lines.length && lines[lines.length - 1].trim() === "```") {
    lines.pop();
  }
  while (lines.length && lines[0].trim() === "```") {
    lines.shift();
  }
  return lines.join("\n").trim();
}

export function getMermaidRenderCandidates(text: string): string[] {
  const base = text.replace(/\r/g, "").replace(/^\uFEFF/, "").trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (value: string) => {
    const candidate = value.trim();
    if (!candidate || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    candidates.push(candidate);
  };

  const withoutFences = stripMermaidWrapper(base);
  const fullyTrimmed = stripMermaidLeadingMarker(withoutFences);

  pushCandidate(base);
  pushCandidate(withoutFences);
  pushCandidate(fullyTrimmed);
  pushCandidate(stripMermaidWrapper(fullyTrimmed));
  return candidates;
}
