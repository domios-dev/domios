const MAX_MODELS = 128;

const text = (value, limit) => (typeof value === "string" ? value.trim().slice(0, limit) : "");

/** The models Claude offers this account, or null when it did not say. */
export function readLiveModels(raw) {
  if (!Array.isArray(raw)) return null;
  // An older Claude tells nothing about effort; a newer one leaves it out where there is none.
  const tellsEffort = raw.some((entry) => Array.isArray(entry?.supportedEffortLevels));
  const models = [];
  for (const entry of raw) {
    const id = text(entry?.value, 256);
    // "default" names no model of its own: the one it stands for is listed beside it.
    if (!id || id === "default" || models.some((model) => model.id === id)) continue;
    if (models.length >= MAX_MODELS) break;
    const levels = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels : [];
    models.push({
      id,
      display_name: text(entry.displayName, 256) || null,
      description: text(entry.description, 512) || null,
      effort_levels: tellsEffort ? levels.map((level) => text(level, 32)).filter(Boolean) : null,
    });
  }
  return models.length > 0 ? models : null;
}
