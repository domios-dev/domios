import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useCallback, useEffect, useState } from "react";
import { DEV_BUILD } from "../../lib/devBuild";
import { Cable } from "lucide-react";
import {
  checkProviderIntegration,
  installProviderIntegration,
  uninstallProviderIntegration,
  type ProviderIntegrationHealth,
} from "../../lib/bridge";
import type { ProviderDescriptor } from "../../lib/types";
import { Button } from "../shared/Button";
import { RemoteLocalOnlyNotice, SettingsCard, SettingsPill } from "./shared";
import { useSettingsRemoteTarget } from "./useSettingsTarget";
import { t } from "../../i18n";

export type ProviderIntegrationState =
  | "checking"
  | "healthy"
  | "absent"
  | "stale-version"
  | "untrusted-hash"
  | "needs-repair"
  | "unknown"
  | "error";

export function providerIntegrationState(
  health: ProviderIntegrationHealth | null,
): Exclude<ProviderIntegrationState, "checking" | "error"> {
  if (!health) return "unknown";
  if (health.integration_state === "unknown") return "unknown";
  if (health.integration_state === "absent") return "absent";
  if (health.integration_state === "stale_version") return "stale-version";
  if (health.integration_state === "untrusted_hash") return "untrusted-hash";
  if (health.integration_state === "installed") return "healthy";
  if (typeof health.session_start_hook === "boolean") {
    const stopHookMissing = health.stop_hook === false;
    return health.session_start_hook && !stopHookMissing ? "healthy" : "needs-repair";
  }
  if (typeof health.hooks_installed === "boolean") {
    return health.hooks_installed ? "healthy" : "needs-repair";
  }
  if (typeof health.plugin_installed === "boolean") {
    const current = health.plugin_file_current !== false;
    return health.plugin_installed && current ? "healthy" : "needs-repair";
  }
  return health.status === "ok" ? "healthy" : "unknown";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ProviderIntegrationHealthCard({
  provider,
}: {
  provider: Pick<ProviderDescriptor, "id" | "display_name">;
}) {
  const remoteTarget = useSettingsRemoteTarget();
  const peerId = remoteTarget?.id;
  const [health, setHealth] = useState<ProviderIntegrationHealth | null>(null);
  const [phase, setPhase] = useState<ProviderIntegrationState>("checking");
  const [action, setAction] = useState<"repair" | "uninstall" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyHealth = useCallback((next: ProviderIntegrationHealth) => {
    setHealth(next);
    setPhase(providerIntegrationState(next));
  }, []);

  const refresh = useCallback(async () => {
    setPhase("checking");
    setError(null);
    try {
      applyHealth(await checkProviderIntegration(provider.id, peerId));
    } catch (nextError) {
      setPhase("error");
      setError(errorMessage(nextError));
    }
  }, [applyHealth, provider.id, peerId]);

  useEffect(() => {
    let active = true;
    setPhase("checking");
    setError(null);
    void checkProviderIntegration(provider.id, peerId).then((next) => {
      if (active) applyHealth(next);
    }).catch((nextError) => {
      if (!active) return;
      setPhase("error");
      if (DEV_BUILD) console.debug("Background provider integration status check failed", nextError);
    });
    return () => {
      active = false;
    };
  }, [applyHealth, provider.id, peerId]);

  const repair = useCallback(async () => {
    if (peerId) return;
    setAction("repair");
    setError(null);
    try {
      await installProviderIntegration(provider.id);
      applyHealth(await checkProviderIntegration(provider.id));
    } catch (nextError) {
      setError(errorMessage(nextError));
    } finally {
      setAction(null);
    }
  }, [applyHealth, provider.id, peerId]);

  const uninstall = useCallback(async () => {
    if (peerId) return;
    setAction("uninstall");
    setError(null);
    try {
      await uninstallProviderIntegration(provider.id);
      applyHealth(await checkProviderIntegration(provider.id));
    } catch (nextError) {
      setError(errorMessage(nextError));
    } finally {
      setAction(null);
    }
  }, [applyHealth, provider.id, peerId]);

  const busy = action !== null || phase === "checking";
  const staleSessionStart = health?.session_start_hook === false;
  const staleStopHook = health?.stop_hook === false;
  const staleHooks = [
    ...(staleSessionStart ? ["session-start"] : []),
    ...(staleStopHook ? ["stop"] : []),
  ];

  return (
    <SettingsCard
      icon={<Cable size={16} />}
      title={t("Harness integration")}
      headerRight={<IntegrationStatePill state={phase} />}
      description={t("{provider} hooks tell Domios when a session starts and stops, so each tab binds to its own session.", { provider: provider.display_name })}
    >
      <div
        aria-live="polite"
        data-provider-integration={provider.id}
        data-provider-integration-state={phase}
        className="space-y-2.5"
      >
        {(phase === "needs-repair" || phase === "absent" || phase === "stale-version" || phase === "untrusted-hash") && (
          <div
            role="alert"
            data-provider-integration-stale-hooks={staleHooks.join(",")}
            data-provider-integration-action-required={health?.repair_requires_consent === true ? "explicit-consent" : undefined}
            className="text-xs text-[var(--ct-fg)]"
          >
            <InlineErrorNotice description={{ title: t("The harness integration needs attention"), cause: phase === "absent"
              ? t("The integration is absent. Install it before starting a new agent session.")
              : phase === "stale-version"
                ? t("The integration is from an older release. Refresh it before starting a new agent session.")
                : phase === "untrusted-hash"
                  ? t("Codex does not trust this hook content. Grant trust before starting a new agent session.")
                  : staleSessionStart
              ? t("The session-start hook is missing or stale. Repair the integration before starting a new agent session.")
              : staleStopHook
                ? t("The stop hook is missing or stale. Repair the integration to restore agent stop callbacks.")
                : t("The harness hook integration is incomplete and needs repair."), raw: "", actions: [] }} />
          </div>
        )}

        {health?.codeterm_binding_fallback_source && (
          <div
            role="status"
            data-provider-integration-binding-fallback={health.codeterm_binding_fallback_source}
            className="text-xs text-[var(--ct-fg)]"
          >
            {t("The last session bound through {source}; its session hook may not have run.", { source: health.codeterm_binding_fallback_source })}
          </div>
        )}

        {health?.target && (
          <div className="flex items-center justify-between gap-3 text-[10px]">
            <span className="text-[var(--ct-muted)]">Configuration</span>
            <code className="truncate text-[var(--ct-muted-fg)]">{health.target}</code>
          </div>
        )}

        {error && (
          <InlineErrorNotice error={error} operation={t("checking provider access")} blocking />
        )}

        {remoteTarget && (
          <RemoteLocalOnlyNotice
            machineName={remoteTarget.name}
            subject={t("Installing or uninstalling harness hooks")}
          />
        )}

        <div className="flex items-center justify-end gap-2">
          <Button
            size="compact"
            onClick={() => void refresh()}
            disabled={busy}
            aria-label={t("Re-check {provider} integration", { provider: provider.display_name })}
            data-provider-integration-action="refresh"
            className="text-[10px]"
          >
            Re-check
          </Button>
          {phase === "healthy" && (
            <Button
              variant="danger"
              size="compact"
              onClick={() => void uninstall()}
              loading={action === "uninstall"}
              disabled={busy || Boolean(remoteTarget)}
              aria-label={t("Uninstall {provider} integration", { provider: provider.display_name })}
              data-provider-integration-action="uninstall"
              className="text-[10px]"
            >
              Uninstall
            </Button>
          )}
          {(phase === "needs-repair" || phase === "absent" || phase === "stale-version" || phase === "untrusted-hash") && (
            <Button
              variant="primary"
              size="compact"
              onClick={() => void repair()}
              loading={action === "repair"}
              disabled={busy || Boolean(remoteTarget)}
              aria-label={t("Repair {provider} integration", { provider: provider.display_name })}
              data-provider-integration-action="repair"
              data-provider-integration-consent="explicit"
              className="text-[10px]"
            >
              {phase === "absent" ? t("Install") : phase === "stale-version" ? t("Refresh") : phase === "untrusted-hash" ? t("Grant trust") : t("Repair")}
            </Button>
          )}
        </div>
      </div>
    </SettingsCard>
  );
}

function IntegrationStatePill({ state }: { state: ProviderIntegrationState }) {
  if (state === "healthy") return <SettingsPill tone="green">healthy</SettingsPill>;
  if (state === "absent") return <SettingsPill tone="amber">absent</SettingsPill>;
  if (state === "stale-version") return <SettingsPill tone="amber">stale version</SettingsPill>;
  if (state === "untrusted-hash") return <SettingsPill tone="red">untrusted hook</SettingsPill>;
  if (state === "needs-repair") return <SettingsPill tone="amber">needs repair</SettingsPill>;
  if (state === "error") return <SettingsPill tone="red">check failed</SettingsPill>;
  if (state === "checking") return <SettingsPill>checking</SettingsPill>;
  return <SettingsPill>unknown</SettingsPill>;
}
