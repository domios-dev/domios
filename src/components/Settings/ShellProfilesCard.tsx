import { InlineErrorNotice } from "../shared/ErrorNotice";
import { TerminalSquare } from "lucide-react";
import { useShellProfiles } from "../../hooks/useShellProfiles";
import type { AppConfig } from "../../lib/types";
import { SettingsCard } from "./shared";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { t } from "../../i18n";

export function ShellProfilesCard({ config, onUpdate }: {
  config: AppConfig;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
}) {
  const remoteTarget = useSettingsRemoteTarget();
  const { profiles, error, loading, refresh } = useShellProfiles(remoteTarget?.id);
  const selected = config.terminal.default_shell ?? "";
  return (
    <SettingsCard icon={<TerminalSquare size={16} />} title={t("Shell")}>
      <label className="flex flex-col gap-1 text-xs">
        <span>Default shell</span>
        <select
          value={selected}
          onChange={(event) => onUpdate("terminal", { default_shell: event.target.value || null })}
          className="bg-[var(--ct-bg)] border border-[var(--ct-border)] rounded px-3 py-1.5 text-[var(--ct-fg)]"
        >
          <option value="">Automatic</option>
          {selected && !profiles.some((profile) => profile.id === selected) && (
            <option value={selected}>{t("{shell} (unavailable)", { shell: selected })}</option>
          )}
          {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
        </select>
      </label>
      <button type="button" disabled={loading} onClick={() => void refresh()} className="text-xs text-[var(--ct-accent)] disabled:opacity-50">
        Refresh shells
      </button>
      {error && <InlineErrorNotice error={error} operation={t("detecting shells")} blocking />}
    </SettingsCard>
  );
}
