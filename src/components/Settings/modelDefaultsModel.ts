import type { RuntimeServiceTierSelection as ServiceTierSelection } from "../../../packages/plugin-sdk/src/agentRuntime";
import type { AppConfig } from "../../lib/types";
import type { HelpSectionId } from "../../help/types";
import { msg } from "../../i18n";

export interface ModelDefaultRow {
  key: string;
  subject: string;
  provider: string;
  model: string;
  replacedFrom?: string;
}

export function modelDefaultGuideSection(row: ModelDefaultRow): HelpSectionId {
  return row.key.startsWith("memory.") ? "memory" : "agents";
}

export function modelDefaultPatch(config: AppConfig, row: ModelDefaultRow, model: string, serviceTier?: ServiceTierSelection): Partial<AppConfig> {
  if (row.key === `agents.${row.provider}.default_model`) {
    return { agents: { ...config.agents, [row.provider]: { ...config.agents?.[row.provider], default_model: model, ...(serviceTier !== undefined ? { default_service_tier: serviceTier.id ?? "" } : {}) } } };
  }
  for (const key of ["extraction_model", "dreaming_model", "worker_model"] as const) {
    if (row.key === `memory.${key}`) return { memory: { ...config.memory, [key]: model },
      ...(serviceTier !== undefined ? { agents: { ...config.agents, [row.provider]: { ...config.agents?.[row.provider], default_service_tier: serviceTier.id ?? "" } } } : {}) };
  }
  throw new Error("Unknown model default");
}

function workerAgent(configured: string | undefined, fallback: string): string {
  return configured?.trim() ? configured : fallback;
}

/** Mirrors the daemon's stored-default inventory, so Settings lists what it repairs. */
export function modelDefaultRows(config: AppConfig): ModelDefaultRow[] {
  const replaced = config.model_defaults?.replaced ?? {};
  const rows: ModelDefaultRow[] = [];
  const push = (key: string, subject: string, provider: string, model: string | null | undefined) => {
    const value = model?.trim();
    if (!value) return;
    const record = replaced[key];
    const replacedFrom = record && record.to.toLowerCase() === value.toLowerCase() ? record.from : undefined;
    rows.push({ key, subject, provider, model: value, replacedFrom });
  };
  for (const provider of Object.keys(config.agents ?? {}).sort()) {
    push(`agents.${provider}.default_model`, msg("Default model"), provider, config.agents[provider]?.default_model);
  }
  const memory = config.memory;
  if (memory) {
    const fallback = config.general_agent?.agent_provider ?? "";
    const extraction = workerAgent(memory.extraction_agent, fallback);
    const dreaming = workerAgent(memory.dreaming_agent, fallback);
    push("memory.extraction_model", msg("Memory extraction"), extraction, memory.extraction_model);
    push("memory.dreaming_model", msg("Memory dreaming"), dreaming, memory.dreaming_model);
    const workerProvider = !memory.extraction_model?.trim() ? extraction : !memory.dreaming_model?.trim() ? dreaming : null;
    if (workerProvider) push("memory.worker_model", msg("Memory workers"), workerProvider, memory.worker_model);
  }
  return rows;
}
