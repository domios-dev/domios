import { isModelAlias, modelDisplayName } from "./modelIdentity.mjs";

const MAX_MODELS = 128;

const text = (value, limit) => (typeof value === "string" ? value.trim().slice(0, limit) : "");

/** The models Claude offers this account, or null when it did not say. */
export function readLiveModels(raw) {
  if (!Array.isArray(raw)) return null;
  const entries = raw.slice(0, MAX_MODELS);
  const unresolvedFamily = entries.some(entry => {
    const alias = text(entry?.value, 256);
    if (!/^(opus|sonnet|haiku|fable)$/.test(alias)) return false;
    if (text(entry?.resolvedModel, 256)) return false;
    return !entries.some(candidate => (text(candidate?.resolvedModel, 256) || text(candidate?.value, 256)).startsWith(`claude-${alias}-`));
  });
  // An alias-only reply cannot replace exact version choices; keep the manifest fallback.
  if (unresolvedFamily) return null;
  // An older Claude tells nothing about effort; a newer one leaves it out where there is none.
  const tellsEffort = entries.some((entry) => Array.isArray(entry?.supportedEffortLevels));
  const models = [];
  const append = (id, entry) => {
    if (!id || id === "default" || models.some((model) => model.id === id) || models.length >= MAX_MODELS) return;
    const levels = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels : [];
    models.push({
      id,
      display_name: modelDisplayName(id, text(entry.displayName, 256)),
      description: text(entry.description, 512) || null,
      effort_levels: tellsEffort ? levels.map((level) => text(level, 32)).filter(Boolean) : null,
    });
  };
  for (const entry of entries) {
    if (models.length >= MAX_MODELS) break;
    const id = text(entry?.resolvedModel, 256) || text(entry?.value, 256);
    // "default" names no model of its own: the one it stands for is listed beside it.
    append(id, entry);
    const value = text(entry?.value, 256);
    if (isModelAlias(value)) append(value, entry);
    // Saved family aliases remain valid even when Claude lists only exact models.
    const family = /^claude-(opus|sonnet|haiku|fable)-\d+(?:-\d|$)/.exec(id);
    if (family) append(family[1], entry);
  }
  return models.length > 0 ? models : null;
}
