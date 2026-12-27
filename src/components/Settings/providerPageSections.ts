import type { ProviderDescriptor } from "../../lib/types";
import { formatCompact } from "../../lib/formatCompact";
import { t, tp } from "../../i18n";

export interface ProviderPageSections {
  integration: boolean;
  modelEndpoints: boolean;
}

export function providerPageSections(
  provider: Pick<ProviderDescriptor, "has_hooks" | "supports_model_endpoints">,
): ProviderPageSections {
  return {
    integration: provider.has_hooks === true,
    modelEndpoints: provider.supports_model_endpoints === true,
  };
}

type SummaryInput = Pick<ProviderDescriptor, "transport" | "available_models" | "cli_status">;

/** What a provider is and whether it can run, instead of its id. */
export function providerSummary(provider: SummaryInput): string {
  const kind = provider.transport === "chat_backend" ? t("Chat backend") : t("Terminal agent");
  if (provider.cli_status?.installed === false) return t("{kind} · not installed", { kind });
  const models = provider.available_models?.length ?? 0;
  if (models === 0) return kind;
  return tp("{kind} · {formatted} model", "{kind} · {formatted} models", models, { kind, formatted: formatCompact(models) });
}
