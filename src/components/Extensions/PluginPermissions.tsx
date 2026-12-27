import { useState } from "react";
import { Mic, Shield } from "lucide-react";
import type { SensitivePermission } from "../../lib/pluginConsentModel";
import { setPluginPermission } from "../../lib/pluginConsent";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { LiquidToggle } from "../shared/LiquidToggle";
import { GroupLabel } from "./shared";
import { t } from "../../i18n";

function permissionIcon(key: string) {
  const props = { size: 16, strokeWidth: 1.75, "aria-hidden": true as const, className: "store-sheet-row-icon" };
  if (key === "local_recording" || key === "read_audio") return <Mic {...props} />;
  return <Shield {...props} />;
}

export function PluginPermissions({
  pluginId,
  permissions,
  flat = false,
}: {
  pluginId: string;
  permissions?: SensitivePermission[] | null;
  flat?: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!permissions?.length) return null;

  async function change(key: string, allowed: boolean) {
    setBusy(key);
    setError(null);
    try {
      await setPluginPermission(pluginId, key, allowed);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(null);
    }
  }

  if (flat) {
    return (
      <>
        {permissions.map((permission) => (
          <li key={permission.key} className="store-sheet-access-row">
            {permissionIcon(permission.key)}
            <span className="store-sheet-access-text">{permission.label}</span>
            <LiquidToggle
              aria-label={permission.label}
              checked={permission.allowed}
              disabled={busy !== null}
              onCheckedChange={(allowed) => void change(permission.key, allowed)}
            />
          </li>
        ))}
        {error && (
          <li className="store-sheet-access-error">
            <InlineErrorNotice error={error} operation={t("changing plugin permissions")} blocking />
          </li>
        )}
      </>
    );
  }

  return (
    <section
      aria-label="Permissions"
      className="ct-card ct-card--static p-4"
    >
      <GroupLabel>Permissions</GroupLabel>
      <div className="divide-y divide-[var(--ct-border-subtle)]">
        {permissions.map((permission) => (
          <div key={permission.key} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
            <div className="min-w-0 text-[12.5px] font-medium text-[var(--ct-fg)]">{permission.label}</div>
            <LiquidToggle
              aria-label={permission.label}
              checked={permission.allowed}
              disabled={busy !== null}
              onCheckedChange={(allowed) => void change(permission.key, allowed)}
            />
          </div>
        ))}
      </div>
      {error && (
        <div className="mt-2">
          <InlineErrorNotice error={error} operation={t("changing plugin permissions")} blocking />
        </div>
      )}
    </section>
  );
}
