const FAMILIES = {opus:"Opus", sonnet:"Sonnet", haiku:"Haiku", fable:"Fable"};

export function isModelAlias(id) {
  return /^(?:(?:opus|sonnet|haiku|fable)(?:\[1m\])?|best|opusplan)$/i.test(id);
}

export function modelDisplayName(id, reported = "") {
  const alias = /^(opus|sonnet|haiku|fable)(\[1m\])?$/.exec(id.toLowerCase());
  if (alias) return `${FAMILIES[alias[1]]}${alias[2] ? " (1M context)" : ""}`;
  if (id === "best") return "Claude Best";
  if (id === "opusplan") return "Opus Plan";
  const major = /^claude-(opus|sonnet|haiku|fable)-(\d+)$/.exec(id);
  if (major) return `${FAMILIES[major[1]]} ${major[2]}`;
  const exact = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d{1,3})(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (exact) return `${FAMILIES[exact[1]]} ${exact[2]}.${exact[3]}${exact[4] ? " (1M context)" : ""}`;
  return reported || id;
}
