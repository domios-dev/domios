import type { HelpSectionId } from "../../help/types";
import { Bot } from "lucide-react";
import { invoke } from "../../lib/bridge";
import { GeneralAgentProviderChoice } from "./GeneralAgentProviderChoice";
import { Button } from "../shared/Button";
import { SettingsCard, Toggle } from "./shared";
import type { AppConfig } from "../../lib/types";
import { capabilityHintsEnabled, capabilityHintsPatch } from "./generalAgentSettingsModel";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { t } from "../../i18n";

interface GeneralAgentCardProps {
  config: AppConfig;
  peerId?: string;
  onOpenGuide?: (section: HelpSectionId) => void;
  onSwitchProvider?: (provider: string) => Promise<void>;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
}

export function GeneralAgentCard({ config, peerId, onUpdate, onSwitchProvider, onOpenGuide }: GeneralAgentCardProps) {
  const remoteTarget = useSettingsRemoteTarget();
  const targetPeerId = peerId !== undefined ? peerId : remoteTarget?.id;
  return (
    <SettingsCard
      icon={<Bot size={16} />}
      title={t("General Agent")}
      description={t("Always-on AI assistant in a protected workspace. Starts automatically with Domios. Changing harness asks before restarting your General Agent.")}
    >
      <Toggle
        toggleKey="enable-general-agent"
        label={t("Enable General Agent")}
        checked={config.general_agent?.enabled ?? true}
        onChange={(v) => onUpdate("general_agent", { enabled: v })}
      />
      <Toggle
        toggleKey="suggest-domios-features-i-have-when-relevant"
        label={t("Suggest Domios features I have when relevant")}
        checked={capabilityHintsEnabled(config.general_agent)}
        onChange={(enabled) => onUpdate("general_agent", capabilityHintsPatch(enabled))}
      />
      {config.general_agent?.enabled && (
        <div className="space-y-3">
            {onSwitchProvider && <GeneralAgentProviderChoice current={config.general_agent?.agent_provider}
              peerId={targetPeerId}
              enabled={config.general_agent?.enabled ?? true} onSwitch={onSwitchProvider} onOpenGuide={onOpenGuide} />}

            <Button
              variant="ghost"
              size="compact"
              data-testid="settings-general-agent-restart"
              onClick={() => {
                invoke("restart_general_agent", targetPeerId ? { peerId: targetPeerId } : undefined)
                  .catch((e) => console.error("GA restart failed:", e));
              }}
              className="text-[11px]"
            >
              Restart
            </Button>
        </div>
      )}
    </SettingsCard>
  );
}
