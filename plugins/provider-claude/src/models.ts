import { ioJson, ioEncoded, type HostIoSteps } from "@codeterm/plugin-sdk";
import type { ModelInfo } from "@codeterm/plugin-sdk";
import { manifest } from "./shared";
import { modelWithCapabilities } from "./modelCapabilities";
import { isModelAlias, modelDisplayName } from "../sdk-host/modelIdentity.mjs";
import { classifyAccessError } from "../../provider-shared/accessError";
import { billingRefusal } from "./signals";

interface AnthropicModelsResponse { data?: AnthropicModel[] }
interface AnthropicModel { id?: string; display_name?: string; displayName?: string }

const FAMILIES = ["opus", "sonnet", "haiku", "fable"];

/** What the `claude --version` probe came back with. */
export type CliProbe =
  | { kind: "version"; version: number[] }
  | { kind: "unreachable" };

export type Availability = "available" | "unavailable" | "unknown";

/**
 * The whole decision, pure and I/O-free. A probe that could not run reports
 * unknown: unavailable means the CLI told us it cannot, never that we failed
 * to ask. Callers that already hold a definite negative pass it as `declared`.
 */
export function decideAvailability(
  probe: CliProbe,
  minimum: number[],
  declared?: boolean,
): Availability {
  if (declared === false) return "unavailable";
  if (probe.kind !== "version") return "unknown";
  return atLeast(probe.version, minimum) ? "available" : "unavailable";
}

export function* discoverAnthropicModels(): HostIoSteps<ModelInfo[] | null> {
  const installed = (yield* probeInstalledCli());
  const key = host.envGet("ANTHROPIC_API_KEY") || host.envGet("CLAUDE_API_KEY");
  const live = (yield* fetchLiveModels(key));
  if (!live) return applyInstalledCapabilities(manifestModels(), installed);
  const mapped = mapAliasesToLive(manifestModels(), live, installed);
  return mapped.length ? applyInstalledCapabilities(mapped, installed, true) : null;
}

export function manifestModels(): ModelInfo[] {
  const m = manifest();
  if (!Array.isArray(m && m.models)) return [];
  return m!.models!.map((model) => modelWithCapabilities({
    ...model,
    id: model.id,
    displayName: modelDisplayName(model.id, model.displayName),
    ...(model.description ? { description: model.description } : {}),
  }));
}

function* fetchLiveModels(key: string | null): HostIoSteps<AnthropicModel[] | null> {
  if (!key) return null;
  let raw: string;
  try {
    raw = (yield* ioEncoded(host.io.fetch({
      url: "https://api.anthropic.com/v1/models?limit=1000",
      method: "GET",
      timeoutMs: 3000,
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
    })));
  } catch (_) {
    return null;
  }
  const response = safeJson(raw) as { status?: number; body?: string } | null;
  if (!response || response.status !== 200 || typeof response.body !== "string") return null;
  const body = safeJson(response.body) as AnthropicModelsResponse | null;
  const data = body && body.data;
  if (!Array.isArray(data)) return null;
  const out: AnthropicModel[] = [];
  for (let i = 0; i < data.length; i++) {
    const item = data[i];
    if (item && typeof item.id === "string" && item.id.trim()) out.push(item);
  }
  return out.length ? out : null;
}

// A throw, a non-zero exit and unparsable output are the same fact: we could
// not ask. None of them is the CLI answering no.
function* probeInstalledCli(): HostIoSteps<CliProbe> {
  let raw: string;
  try {
    raw = (yield* ioJson({ op: "providerVersion" }));
  } catch (_) {
    return { kind: "unreachable" };
  }
  const result = safeJson(raw) as { status?: string; version?: string } | null;
  if (!result || result.status !== "detected") return { kind: "unreachable" };
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(result.version || ""));
  if (!match) return { kind: "unreachable" };
  return { kind: "version", version: [Number(match[1]), Number(match[2]), Number(match[3])] };
}

function applyInstalledCapabilities(models: ModelInfo[], probe: CliProbe, liveDiscovery = false): ModelInfo[] {
  return models.map((model) => {
    const declaredMinimum = minimumModelCli(model.id);
    const minimum = declaredMinimum?.split(".").map(Number);
    if (!minimum) return { ...model };
    const verdict = decideAvailability(probe, minimum, liveDiscovery ? model.available : undefined);
    // An unknown verdict publishes no boolean at all: a boolean here is what
    // the cache would freeze and the picker would grey out.
    if (verdict === "unknown") {
      const unknown: ModelInfo = {
        ...model, availability: "unknown",
        description: `${model.description || model.displayName} Requires Claude Code ${declaredMinimum} or later; update Claude Code if this model is refused.`,
      };
      delete unknown.available;
      return unknown;
    }
    const update = probe.kind === "version" && !atLeast(probe.version, minimum);
    return {
      ...model, available: verdict === "available", availability: verdict,
      ...(update ? {
        badge: "Claude update required",
        description: `Update Claude Code to ${declaredMinimum} or later to use ${model.displayName}.`,
      } : {}),
    };
  });
}

export function minimumModelCli(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const minimums = manifest()?.cliCompatibility?.modelMinimumCli;
  const pin = model.replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "");
  return minimums?.[model] ?? minimums?.[pin];
}

export function modelRefusalMessage(message: string, model: string | null | undefined, errorKind?: unknown): string {
  const minimum = minimumModelCli(model);
  if (!minimum) return message;
  const refusal = { error: errorKind, message: { content: [{ type: "text", text: message }] } };
  if (billingRefusal(refusal) || classifyAccessError(errorKind, refusal) !== "other") return message;
  return `${message}\nThis model requires Claude Code ${minimum} or later. Update Claude Code if this version cannot use it.`;
}

function atLeast(version: number[], minimum: number[]): boolean {
  for (let i = 0; i < minimum.length; i++) {
    const actual = version[i] || 0;
    if (actual !== minimum[i]) return actual > minimum[i];
  }
  return true;
}

function mapAliasesToLive(aliases: ModelInfo[], live: AnthropicModel[], installed: CliProbe): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (let i = 0; i < aliases.length; i++) {
    const alias = aliases[i];
    const family = familyOf(alias, installed);
    const match = isModelAlias(alias.id)
      ? family ? bestLiveMatch(live, family) : null
      : live.find(model => model.id === alias.id);
    const mapped: ModelInfo = {
      ...alias,
      id: alias.id,
      displayName: modelDisplayName(alias.id, alias.displayName),
    };
    if (alias.description) mapped.description = alias.description;
    mapped.available = !!match;
    out.push(mapped);
  }
  for (const model of live) {
    if (!model.id || out.some(entry => entry.id === model.id)) continue;
    out.push(modelWithCapabilities({
      id: model.id, displayName: modelDisplayName(model.id, liveDisplay(model)),
      available: true, group: isModelAlias(model.id) ? "Always uses the latest version" : "Additional models",
    }));
  }
  return out;
}

function familyOf(alias: ModelInfo, installed: CliProbe): string | null {
  const id = alias.id.toLowerCase();
  if (id === "best") return installed.kind === "version" && !atLeast(installed.version, [2, 1, 321]) ? "fable" : "opus";
  if (id === "opusplan") return "opus";
  const hay = (id.replace(/\[1m\]$/, "") + " " + alias.displayName).toLowerCase();
  for (let i = 0; i < FAMILIES.length; i++) {
    if (hay.indexOf(FAMILIES[i]) !== -1) return FAMILIES[i];
  }
  return null;
}

function bestLiveMatch(live: AnthropicModel[], family: string): AnthropicModel | null {
  let best: AnthropicModel | null = null;
  let bestKey = -1;
  for (let i = 0; i < live.length; i++) {
    const m = live[i];
    const hay = (String(m.id || "") + " " + liveDisplay(m)).toLowerCase();
    if (hay.indexOf(family) === -1) continue;
    const k = versionKey(versionOf(m));
    if (k >= bestKey) { bestKey = k; best = m; }
  }
  return best;
}

function liveDisplay(m: AnthropicModel): string {
  if (typeof m.display_name === "string" && m.display_name.trim()) return m.display_name.trim();
  if (typeof m.displayName === "string" && m.displayName.trim()) return m.displayName.trim();
  return "";
}

// segments are dash-separated (claude-opus-4-8 → 4.8).
function versionOf(m: AnthropicModel): string {
  const fromName = matchVersion(liveDisplay(m));
  if (fromName) return fromName;
  const id = String(m.id || "");
  const seg = /(\d+)-(\d+)/.exec(id);
  if (seg) return seg[1] + "." + seg[2];
  return matchVersion(id.replace(/-/g, "."));
}

function matchVersion(s: string): string {
  const m = /(\d+(?:\.\d+)?)/.exec(s);
  return m ? m[1] : "";
}

function versionKey(v: string): number {
  if (!v) return 0;
  const parts = v.split(".");
  const major = parseInt(parts[0], 10) || 0;
  const minor = parts.length > 1 ? (parseInt(parts[1], 10) || 0) : 0;
  return major * 1000 + minor;
}

function safeJson(s: string | null | undefined): unknown {
  try { return JSON.parse(String(s || "null")); } catch (_) { return null; }
}
