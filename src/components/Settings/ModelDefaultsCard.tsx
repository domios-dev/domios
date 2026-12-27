import { Cpu, RefreshCcw } from "lucide-react";
import type { AppConfig, ProviderDescriptor } from "../../lib/types";
import { useAgentDescriptors } from "../../lib/useAgentDescriptor";
import { modelDefaultGuideSection, modelDefaultPatch, modelDefaultRows } from "./modelDefaultsModel";
import { GeneralAgentProviderChoice } from "./GeneralAgentProviderChoice";
import { DefaultModelPicker } from "./DefaultModelPicker";
import { SettingsCard } from "./shared";
import type { HelpSectionId } from "../../help/types";
import { GuideInfoButton } from "./GuideInfoButton";
import { t } from "../../i18n";

export function ModelDefaultsCard({ config, peerId, providers, onUpdate, onSwitchGeneralProvider, onOpenGuide }: {
  config: AppConfig;
  peerId?: string;
  providers?: ProviderDescriptor[];
  onSwitchGeneralProvider?: (provider: string) => Promise<void>;
  onOpenGuide?: (section: HelpSectionId) => void;
  onUpdate?: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
}) {
  const localDescriptors = useAgentDescriptors();
  const descriptors = providers ?? localDescriptors;
  const rows = modelDefaultRows(config);
  const providerName = (id: string) => descriptors.find((provider) => provider.id === id)?.display_name ?? id;
  const [replacedBefore, replacedAfter] = t("Updated automatically from {model}").split("{model}");
  return (
    <SettingsCard
      icon={<Cpu size={16} />}
      title={t("Model defaults")}
      description={t("Models used when nothing else picks one. When a harness stops offering a model, its default moves to the closest model it still offers.")}
    >
      {onSwitchGeneralProvider && <div className="mb-2 border-b border-[var(--ct-border)] pb-5">
        <GeneralAgentProviderChoice current={config.general_agent?.agent_provider} peerId={peerId} onOpenGuide={onOpenGuide}
          enabled={config.general_agent?.enabled ?? true} onSwitch={onSwitchGeneralProvider} />
      </div>}
      {rows.some((row) => row.key.startsWith("memory.")) && <h3 className="mt-2 text-sm font-medium text-[var(--ct-fg)]">Background models</h3>}
      {rows.length === 0 ? (
        <p className="text-xs text-[var(--ct-muted-fg)]">
          No model defaults are set, so each harness starts sessions on its own default.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-[var(--ct-border-subtle)]" aria-label="Model defaults">
          {rows.map((row) => (
            <li key={row.key} className="flex items-baseline justify-between gap-3 py-2" data-testid="model-default-row">
              <span className="flex min-w-0 items-center gap-1 text-xs text-[var(--ct-fg)]">
                <span>
                {t(row.subject)}{" "}
                <span className="text-[var(--ct-muted-fg)]">{t("for {provider}", { provider: providerName(row.provider) })}</span>
                </span>
                {onOpenGuide && <GuideInfoButton label={t(row.subject)} section={modelDefaultGuideSection(row)} onOpen={onOpenGuide} />}
              </span>
              <span className="flex min-w-0 flex-col items-end gap-0.5 text-right">
                {onUpdate ? <DefaultModelPicker providerId={row.provider}
                  descriptor={providers?.find((provider) => provider.id === row.provider)}
                  value={row.model}
                  serviceTier={typeof config.agents?.[row.provider]?.default_service_tier === "string" ? {id: (config.agents[row.provider].default_service_tier as string) || null} : undefined}
                  onChange={(model, serviceTier) => {
                  const patch = modelDefaultPatch(config, row, model, serviceTier);
                  if (patch.agents) onUpdate("agents", patch.agents);
                  if (patch.memory) onUpdate("memory", patch.memory);
                }} /> : <code className="truncate text-[11px] text-[var(--ct-fg)]">{row.model}</code>}
                {row.replacedFrom && (
                  <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--ct-accent)]" data-testid="model-default-replaced">
                    <RefreshCcw size={10} aria-hidden />
                    <span>{replacedBefore}<code>{row.replacedFrom}</code>{replacedAfter}</span>
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </SettingsCard>
  );
}
