import { cronToSchedule, type ScheduleFreq } from "./dreamSchedule";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { formatUntil } from "../../lib/timeLabels";
import { Cog, Moon, Play, RefreshCw } from "lucide-react";
import type { AppConfig, CronJob } from "../../lib/types";
import { useAgentProviders } from "../../hooks/useAgentProviders";
import { localFetch, daemonAuthToken, daemonHttpBase } from "../../lib/webApi";
import { Label, SettingsCard, SettingsPage, Toggle } from "../Settings/shared";
import { DecisionRerankCard } from "./DecisionRerankCard";
import { resolveWorkerSelection, type WorkerSelection } from "./workerSelection";
import { Button } from "../shared/Button";
import { NumericInput } from "../shared/NumericInput";
import { UI_INPUT } from "../shared/design";
import { t } from "../../i18n";

const inputClass = `${UI_INPUT.fullCompact} min-w-0 !h-8 !rounded-lg !text-xs`;
const maintenanceAction = "!h-[30px] !min-h-0 shrink-0 gap-1.5 whitespace-nowrap !rounded-lg !border-[var(--ct-accent)]/35 !bg-[var(--ct-accent)]/14 !text-[12.5px] !font-semibold !text-[var(--ct-accent)]";
const settingsDescriptionLayout = [
  "max-sm:[&_.ct-settings-card__head]:!grid max-sm:[&_.ct-settings-card__head]:grid-cols-[28px_minmax(0,1fr)_auto]",
  "max-sm:[&_.ct-settings-card__heading]:!contents",
  "max-sm:[&_.ct-settings-card__title]:col-start-2 max-sm:[&_.ct-settings-card__title]:row-start-1 max-sm:[&_.ct-settings-card__title]:self-center",
  "max-sm:[&_.ct-settings-card__aside]:col-start-3 max-sm:[&_.ct-settings-card__aside]:row-start-1",
  "max-sm:[&_.ct-settings-card__desc]:col-span-full max-sm:[&_.ct-settings-card__desc]:row-start-2",
].join(" ");

function scheduleToCron(freq: ScheduleFreq, time: string): string | null {
  if (freq === "off") return null;
  const [hh, mm] = time.split(":").map((n) => parseInt(n, 10));
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  const m = mm;
  const h = hh;
  switch (freq) {
    case "daily": return `${m} ${h} * * *`;
    case "every-2": return `${m} ${h} */2 * *`;
    case "every-3": return `${m} ${h} */3 * *`;
    case "weekly": return `${m} ${h} * * 0`;
  }
}

function freqLabel(freq: ScheduleFreq): string {
  switch (freq) {
    case "daily": return t("Daily");
    case "every-2": return t("Every 2 days");
    case "every-3": return t("Every 3 days");
    case "weekly": return t("Weekly (Sunday)");
    case "off": return t("Off");
  }
}

function relativeFromNow(target: number): string {
  return target <= Date.now() ? t("soon") : formatUntil(target, Date.now());
}

interface MemorySettingsTabProps {
  config: AppConfig;
  onUpdate: <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => void;
  onOpenAgentsSettings: () => void;
}

export function MemorySettingsTab({ config, onUpdate, onOpenAgentsSettings }: MemorySettingsTabProps) {
  const { providers, loading: modelCatalogLoading } = useAgentProviders();

  const defaultProvider = config.general_agent?.agent_provider || providers[0]?.id || "";
  const defaultMem = {
    extraction_agent: "",
    extraction_model: "",
    auto_extract: true,
    dreaming_agent: "",
    dreaming_model: "",
    worker_model: "",
    worker_timeout_seconds: 1800,
    file_sync_enabled: true,
    file_sync_interval_minutes: 60,
    dedup_threshold: 0.15,
  };
  const mem = { ...defaultMem, ...(config.memory ?? {}) };

  const extractionSelection = resolveWorkerSelection(
    providers, mem.extraction_agent, defaultProvider, mem.extraction_model,
  );
  const dreamingSelection = resolveWorkerSelection(
    providers, mem.dreaming_agent, defaultProvider, mem.dreaming_model,
  );

  const [syncStatus, setSyncStatus] = useState<{ tracked_files: number; stale_files: number } | null>(null);
  const [syncing, setSyncing] = useState(false);

  const api = config.api;
  // daemonHttpBase safely defaults host/port, so never gate fetches on a
  // not-yet-populated config.api — that left the schedule dropdown stuck Off.
  const apiBase = daemonHttpBase(api);
  const authToken = daemonAuthToken(api);
  const apiHeaders: HeadersInit = authToken ? { Authorization: `Bearer ${authToken}` } : {};

  const [dreamCron, setDreamCron] = useState<CronJob | null>(null);
  const [scheduleSaving, setScheduleSaving] = useState(false);

  useEffect(() => {
    if (!apiBase) return;
    localFetch(`/api/mem/sync/status`, { headers: apiHeaders })
      .then(r => r.json())
      .then(d => setSyncStatus(d))
      .catch(() => {});
  }, [apiBase]);

  useEffect(() => {
    if (!apiBase) return;
    localFetch(`/api/crons`, { headers: apiHeaders })
      .then(r => r.ok ? r.json() : [])
      .then((jobs: CronJob[]) => {
        const job = jobs.find(j => j.name === "mem-dreaming-auto");
        if (job) setDreamCron(job);
      })
      .catch(() => {});
  }, [apiBase]);

  const parsed = useMemo(
    () => dreamCron ? cronToSchedule(dreamCron.schedule) : null,
    [dreamCron],
  );
  const currentFreq: ScheduleFreq = !dreamCron
    ? "off"
    : !dreamCron.enabled
      ? "off"
      : parsed?.freq ?? "daily";
  const currentTime = parsed?.time ?? "06:00";

  const applySchedule = useCallback(async (freq: ScheduleFreq, time: string) => {
    if (!apiBase || !dreamCron) return;
    setScheduleSaving(true);
    try {
      if (freq === "off") {
        const r = await localFetch(`/api/crons/${encodeURIComponent(dreamCron.id)}/disable`, {
          method: "POST",
          headers: apiHeaders,
        });
        if (r.ok) setDreamCron(await r.json() as CronJob);
        return;
      }
      const cronStr = scheduleToCron(freq, time);
      if (!cronStr) return;
      let updated: CronJob | null = null;
      if (cronStr !== dreamCron.schedule) {
        const r = await localFetch(`/api/crons/${encodeURIComponent(dreamCron.id)}`, {
          method: "PUT",
          headers: { ...apiHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ schedule: cronStr }),
        });
        if (r.ok) updated = await r.json() as CronJob;
      } else {
        updated = dreamCron;
      }
      if (updated && !updated.enabled) {
        const r2 = await localFetch(`/api/crons/${encodeURIComponent(dreamCron.id)}/enable`, {
          method: "POST",
          headers: apiHeaders,
        });
        if (r2.ok) updated = await r2.json() as CronJob;
      }
      if (updated) setDreamCron(updated);
    } catch { /* ignore */ }
    finally { setScheduleSaving(false); }
  }, [apiBase, dreamCron]);

  const triggerSync = useCallback(async () => {
    if (!apiBase) return;
    setSyncing(true);
    try {
      const r = await localFetch(`/api/mem/sync`, { method: "POST", headers: { "Content-Type": "application/json", ...apiHeaders }, body: "{}" });
      const d = await r.json();
      setSyncStatus({ tracked_files: d.total_tracked ?? 0, stale_files: d.source_missing ?? 0 });
    } catch { /* ignore */ }
    setSyncing(false);
  }, [apiBase]);

  const triggerDream = useCallback(async () => {
    if (!apiBase) return;
    localFetch(`/api/mem/dream`, { method: "POST", headers: { "Content-Type": "application/json", ...apiHeaders }, body: "{}" }).catch(() => {});
  }, [apiBase]);

  const extractionProviderId = useId();
  const extractionModelId = useId();
  const dedupThresholdId = useId();
  const workerTimeoutId = useId();
  const dreamScheduleId = useId();
  const dreamTimeId = useId();
  const dreamingProviderId = useId();
  const dreamingModelId = useId();
  const fileSyncIntervalId = useId();

  const renderProviderSelect = (
    id: string,
    value: string,
    onChange: (v: string) => void,
    selection: WorkerSelection,
    testId: string,
  ) => (
    <Label text={t("Harness")} htmlFor={id}>
      <select id={id} value={value || ""} onChange={(e) => onChange(e.target.value)} className={inputClass} data-testid={testId}>
        <option value="">{t("Default: {provider} / {model}", { provider: selection.providerLabel, model: selection.defaultModelLabel })}</option>
        {providers.map(p => (
          <option key={p.id} value={p.id}>{p.display_name}</option>
        ))}
      </select>
    </Label>
  );

  const renderModelSelect = (
    id: string,
    value: string,
    onChange: (v: string) => void,
    selection: WorkerSelection,
    testId: string,
  ) => {
    const unavailable = Boolean(value) && !selection.modelCompatible;
    const modelOptions = modelCatalogLoading ? [] : selection.modelOptions;
    const disabled = modelOptions.length === 0;
    const emptyLabel = modelCatalogLoading
      ? t("Loading model catalog…")
      : modelOptions.length === 0
        ? t("No models published")
        : t("Provider default: {model}", { model: selection.defaultModelLabel });
    return (
      <Label text={t("Model")} htmlFor={id}>
        <select
          id={id}
          value={unavailable ? "" : value}
          onChange={(e) => onChange(e.target.value)}
          className={inputClass}
          data-testid={testId}
          disabled={disabled}
          aria-busy={modelCatalogLoading}
        >
          <option value="">{emptyLabel}</option>
          {modelOptions.map((model) => (
            <option key={model.id} value={model.id}>{model.display_name}</option>
          ))}
        </select>
        {unavailable && !modelCatalogLoading && (
          <p className="text-[10px] text-amber-500" role="alert">
            {t("The configured model is unavailable for {provider}; choose a catalog model or use {model}.", {
              provider: selection.providerLabel,
              model: selection.defaultModelLabel,
            })}
          </p>
        )}
      </Label>
    );
  };

  const dreamRunButton = (
    <Button
      variant="outline"
      size="sm"
      onClick={triggerDream}
      data-testid="memory-settings-run-dream"
      className={maintenanceAction}
    >
      <Play size={13} aria-hidden="true" /> {t("Run now")}
    </Button>
  );

  const syncRunButton = (
    <Button
      variant="outline"
      size="sm"
      onClick={triggerSync}
      disabled={syncing}
      data-testid="memory-settings-sync-now"
      className={maintenanceAction}
    >
      <RefreshCw size={13} aria-hidden="true" /> {syncing ? t("Syncing...") : t("Sync now")}
    </Button>
  );

  return (
    <div className={settingsDescriptionLayout}>
    <SettingsPage title={t("Memory")}>
      <SettingsCard
        icon={<Cog size={16} />}
        title={t("Extraction")}
        description={t("On save, headless workers extract entities, relations, and decisions into the knowledge graph.")}
      >
        <Toggle
          label={t("Auto-extract on save")}
          checked={mem.auto_extract}
          onChange={(v) => onUpdate("memory", { auto_extract: v })}
        />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {renderProviderSelect(
            extractionProviderId,
            mem.extraction_agent,
            (v) => onUpdate("memory", { extraction_agent: v }),
            extractionSelection,
            "memory-settings-extraction-provider",
          )}
          {renderModelSelect(
            extractionModelId,
            mem.extraction_model,
            (v) => onUpdate("memory", { extraction_model: v }),
            extractionSelection,
            "memory-settings-extraction-model",
          )}
          <Label text={t("Dedup threshold")} htmlFor={dedupThresholdId}>
            <NumericInput
              id={dedupThresholdId}
              min={0.05}
              max={0.5}
              step={0.01}
              value={mem.dedup_threshold}
              onValueChange={(n) => onUpdate("memory", { dedup_threshold: n })}
              className={inputClass}
              data-testid="memory-settings-dedup-threshold"
            />
          </Label>
          <Label text={t("Worker timeout (s)")} htmlFor={workerTimeoutId}>
            <NumericInput
              id={workerTimeoutId}
              min={10}
              max={3600}
              integer
              value={mem.worker_timeout_seconds}
              onValueChange={(n) => onUpdate("memory", { worker_timeout_seconds: n })}
              className={inputClass}
              data-testid="memory-settings-worker-timeout"
            />
          </Label>
        </div>
        <p className="text-xs text-[var(--ct-muted-fg)]">
          Dedup: cosine distance below this triggers dedup. Lower = stricter (default 0.15).
        </p>
      </SettingsCard>

      <SettingsCard
        icon={<Moon size={16} />}
        title={<>{t("Dreaming")} <span className="font-normal text-[var(--ct-muted-fg)]">{t("· nightly optimizer")}</span></>}
        headerRight={dreamRunButton}
        description={t("LLM consolidates, dedups, promotes learnings, prunes stale relations. Runs nightly by default.")}
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
          <Label text={t("Schedule")} htmlFor={dreamScheduleId}>
            <select
              id={dreamScheduleId}
              data-testid="memory-settings-dream-schedule"
              value={currentFreq}
              disabled={!dreamCron || scheduleSaving}
              onChange={(e) => applySchedule(e.target.value as ScheduleFreq, currentTime)}
              className={inputClass}
            >
              {(["daily", "every-2", "every-3", "weekly", "off"] as ScheduleFreq[]).map(f => (
                <option key={f} value={f}>{freqLabel(f)}</option>
              ))}
            </select>
          </Label>
          <Label text={t("At")} htmlFor={dreamTimeId}>
            <input
              id={dreamTimeId}
              type="time"
              value={currentTime}
              disabled={!dreamCron || currentFreq === "off" || scheduleSaving}
              onChange={(e) => applySchedule(currentFreq === "off" ? "daily" : currentFreq, e.target.value)}
              className={inputClass}
              data-testid="memory-settings-dream-time"
            />
          </Label>
        </div>
        {dreamCron && (
          <p className="text-xs text-[var(--ct-muted-fg)]">
            {currentFreq === "off"
              ? t("Disabled — no automatic runs.")
              : dreamCron.enabled && dreamCron.next_run
                ? t("Next run {until} · Runs {freq} at {time}", { until: relativeFromNow(dreamCron.next_run), freq: freqLabel(currentFreq), time: currentTime })
                : t("Runs {freq} at {time}", { freq: freqLabel(currentFreq), time: currentTime })}
            {parsed?.custom && (
              <span className="block opacity-70 mt-0.5">{t("custom: {schedule}", { schedule: dreamCron.schedule })}</span>
            )}
          </p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {renderProviderSelect(
            dreamingProviderId,
            mem.dreaming_agent,
            (v) => onUpdate("memory", { dreaming_agent: v }),
            dreamingSelection,
            "memory-settings-dreaming-provider",
          )}
          {renderModelSelect(
            dreamingModelId,
            mem.dreaming_model,
            (v) => onUpdate("memory", { dreaming_model: v }),
            dreamingSelection,
            "memory-settings-dreaming-model",
          )}
        </div>
      </SettingsCard>

      <SettingsCard
        icon={<RefreshCw size={16} />}
        title={<>{t("File sync")} <span className="font-normal text-[var(--ct-muted-fg)]">{t("· librarian")}</span></>}
        headerRight={syncRunButton}
        description={
          syncStatus
            ? (syncStatus.stale_files > 0
              ? t("Re-vectorizes source-tracked files when they change on disk. No LLM. · Tracked: {tracked} ({stale} stale)", {
                tracked: syncStatus.tracked_files,
                stale: syncStatus.stale_files,
              })
              : t("Re-vectorizes source-tracked files when they change on disk. No LLM. · Tracked: {tracked}", {
                tracked: syncStatus.tracked_files,
              }))
            : t("Re-vectorizes source-tracked files when they change on disk. No LLM.")
        }
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
          <Toggle
            label={t("Periodic sync")}
            checked={mem.file_sync_enabled}
            onChange={(v) => onUpdate("memory", { file_sync_enabled: v })}
          />
          <Label text={t("Interval (min)")} htmlFor={fileSyncIntervalId}>
            <NumericInput
              id={fileSyncIntervalId}
              min={5}
              max={1440}
              integer
              value={mem.file_sync_interval_minutes}
              onValueChange={(n) => onUpdate("memory", { file_sync_interval_minutes: n })}
              className={inputClass}
              data-testid="memory-settings-file-sync-interval"
            />
          </Label>
        </div>
      </SettingsCard>

      <DecisionRerankCard onOpenAgentsSettings={onOpenAgentsSettings} />
    </SettingsPage>
    </div>
  );
}
