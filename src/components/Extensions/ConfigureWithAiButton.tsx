import { InlineErrorNotice } from "../shared/ErrorNotice";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { configureWithAI } from "../../lib/pluginConfigure";
import { invoke } from "../../lib/bridge";
import type { DaemonApiConfig } from "../../lib/webApi";
import { Button } from "../shared/Button";
import type { CatalogEntry } from "./pluginCatalog";
import { t } from "../../i18n";

export function ConfigureWithAiButton({ entry }: { entry: CatalogEntry }) {
  const help = entry.configHelp;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!entry.installed || entry.pendingReload || !help) return null;

  return (
    <div className="relative">
      <Button
        variant="ghost"
        size="sm"
        data-testid="extensions-configure-ai"
        data-plugin-id={entry.id}
        aria-label={t("Configure {name} with AI", { name: entry.displayName })}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          void (async () => {
            try {
              const cfg = await invoke<{ api?: DaemonApiConfig }>("get_config").catch(
                () => ({}) as { api?: DaemonApiConfig },
              );
              await configureWithAI(entry.id, entry.displayName, help, cfg.api ?? {});
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : String(failure));
            } finally {
              setBusy(false);
            }
          })();
        }}
        className="store-ai-ghost-btn inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-xs"
        title={t("Start an AI agent that walks you through setting up {name}", { name: entry.displayName })}
      >
        <Sparkles size={13} aria-hidden="true" />
        {busy ? t("Starting…") : t("Configure with AI")}
      </Button>
      {error && <InlineErrorNotice error={error} operation={t("opening plugin setup")} blocking />}
    </div>
  );
}
