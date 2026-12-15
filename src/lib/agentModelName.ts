/**
 * The catalogue-backed short name a recognised model renders as, mirrored from
 * `codeterm_types::pty::agent_model_name` so the sidebar, the daemon and the
 * CLI cannot disagree about the same tab.
 *
 * The provider catalogues (`plugins/provider-*\/plugin.json`) own the model ids;
 * this module owns the one policy that turns such an id into the short family a
 * bracket shows. The policy is structural so it survives a version bump —
 * `gpt-5.6-sol` and `gpt-5.9-sol` keep their dotted versions — and it is closed
 * over `MODEL_FAMILIES` so an id no catalogue carries is reported unrecognised
 * instead of guessed at.
 */

import type { ProviderDescriptor } from "./types";

export type ModelDisplayCatalogue = readonly Pick<ProviderDescriptor, "id" | "available_models">[];

const nameTokens = (value: string) => value.toLowerCase().split(/[-_.\s]+/).filter(Boolean);

/**
 * A catalogue may list a model under an alias while the running session reports its full id:
 * `vendor-family-5-5-20260101` is the entry named `Family 5.5`. The name must carry a version,
 * so an undated alias never claims another release.
 */
export function namesFullModelId(displayName: string, modelId: string): boolean {
  if (/[/[]/.test(modelId)) return false;
  const name = nameTokens(displayName);
  const id = nameTokens(modelId);
  if (/^\d{8}$/.test(id[id.length - 1] ?? "")) id.pop();
  return name.some((token) => /^\d+$/.test(token))
    && id.length - name.length <= 1
    && name.every((token, index) => id[id.length - name.length + index] === token);
}

/** The catalogue entry of a model, by its exact id or name first, else by the full id a session reports. */
export function findCatalogueModel<T extends { id: string; display_name: string }>(
  models: readonly T[] | undefined,
  candidate: string | null | undefined,
): T | undefined {
  const needle = candidate?.trim().toLowerCase();
  if (!needle) return undefined;
  return models?.find((model) => model.id.toLowerCase() === needle || model.display_name.toLowerCase() === needle)
    ?? models?.find((model) => namesFullModelId(model.display_name, needle));
}

export function resolveModelDisplayName(
  catalogue: ModelDisplayCatalogue,
  providerId: string | null,
  modelId: string,
): string {
  const provider = catalogue.find((entry) => entry.id === providerId);
  return findCatalogueModel(provider?.available_models, modelId)?.display_name || modelId;
}

/** Catalogue aliases and family tokens, lowercased. */
export const MODEL_FAMILIES = [
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "best",
  "opusplan",
  "astra",
  "sol",
  "terra",
  "luna",
  "spark",
  "mini",
] as const;

/**
 * Vendors whose catalogue carries un-codenamed entries (`gpt-5.5`), rendered as
 * `<vendor> <version>` because the version IS the identity there.
 */
const VERSIONED_VENDORS = new Set(["gpt"]);

/** Tokens that name the product line rather than the model. */
const NOISE_TOKENS = new Set(["codex"]);

const FAMILIES = new Set<string>(MODEL_FAMILIES);

function tokenize(model: string): string[] {
  const leaf = model.trim().toLowerCase().split("/").pop() ?? "";
  const body = leaf.replace(/\[1m\]$/, "");
  return body
    .split(/[-_\s]+/)
    .filter((token) => token.length > 0 && !NOISE_TOKENS.has(token));
}

function isVersion(token: string): boolean {
  return /^[0-9.]+$/.test(token) && /[0-9]/.test(token);
}

/** The bare id inside a runtime's qualified `["group","id"]` model value. */
function qualifiedModelLeaf(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed.startsWith("[")) return null;
  try {
    const parts: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parts) || !parts.every((part) => typeof part === "string")) return null;
    const leaves = (parts as string[]).map((part) => part.trim()).filter(Boolean);
    return leaves[leaves.length - 1] ?? null;
  } catch {
    return null;
  }
}

/** Whether a model value is a runtime-qualified id rather than a plain one. */
export function isQualifiedModelId(model: string): boolean {
  return qualifiedModelLeaf(model) !== null;
}

/** The id a label may show: a qualified value's bare id, any other value as is. */
export function plainModelId(model: string): string {
  return qualifiedModelLeaf(model) ?? model.trim();
}

/**
 * The short name for a catalogue model, or `null` when no catalogue claims it.
 * Pure: it only decides what to render and never speaks for the stored value.
 */
export function shortModelName(model: string): string | null {
  const tokens = tokenize(plainModelId(model));
  const familyIndex = tokens.findIndex((token) => FAMILIES.has(token));
  if (familyIndex >= 0) {
    const family = tokens[familyIndex];
    if (tokens[0] === "gpt") {
      const version = tokens.slice(0, familyIndex).reverse().find(isVersion);
      if (version?.includes(".")) return `${version}-${family}`;
    }
    return family;
  }
  const [vendor, ...version] = tokens;
  if (!vendor || !VERSIONED_VENDORS.has(vendor) || version.length === 0) return null;
  return version.every(isVersion) ? `${vendor} ${version.join(".")}` : null;
}
