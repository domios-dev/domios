import { useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { UI_TRAY_BTN } from "../shared/design";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { PluginTrayIcon } from "./pluginTrayIcon";
import {
  usePluginTray,
  type PluginTrayAction,
  type PluginTrayEntry,
  type PluginTrayTone,
} from "./usePluginTray";

type CanonicalTrayTone = "idle" | "active" | "warning" | "error";

function normalizeTone(tone?: PluginTrayTone): CanonicalTrayTone {
  switch (tone) {
    case "active":
    case "ok":
    case "accent":
      return "active";
    case "warning":
    case "warn":
      return "warning";
    case "error":
    case "danger":
      return "error";
    default:
      return "idle";
  }
}

const TONE_DOT_COLOR: Record<Exclude<CanonicalTrayTone, "idle">, string> = {
  active: "var(--ct-ok)",
  warning: "var(--ct-warn)",
  error: "var(--ct-err)",
};

const TONE_TRIGGER_COLOR: Record<CanonicalTrayTone, string> = {
  idle: "text-[var(--ct-muted-fg)]",
  active: "text-[var(--ct-fg)]",
  warning: "text-[var(--ct-warn)]",
  error: "text-[var(--ct-err)]",
};

function actionButtonClass(tone?: PluginTrayTone): string {
  switch (normalizeTone(tone)) {
    case "active":
      return "border-[color-mix(in_srgb,var(--ct-accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--ct-accent)_14%,transparent)] text-[var(--ct-accent)] hover:bg-[color-mix(in_srgb,var(--ct-accent)_22%,transparent)]";
    case "warning":
      return "border-[color-mix(in_srgb,var(--ct-warn)_35%,transparent)] bg-[color-mix(in_srgb,var(--ct-warn)_12%,transparent)] text-[var(--ct-warn)] hover:bg-[color-mix(in_srgb,var(--ct-warn)_20%,transparent)]";
    case "error":
      return "border-[color-mix(in_srgb,var(--ct-err)_35%,transparent)] bg-[color-mix(in_srgb,var(--ct-err)_12%,transparent)] text-[var(--ct-err)] hover:bg-[color-mix(in_srgb,var(--ct-err)_20%,transparent)]";
    default:
      return "border-[var(--ct-border)] bg-[var(--ct-surface-subtle,transparent)] text-[var(--ct-fg)] hover:bg-[var(--ct-hover)]";
  }
}

function entryLabel(entry: PluginTrayEntry): string {
  return entry.snapshot.tooltip || entry.snapshot.title || entry.label || entry.displayName;
}

function entryTitle(entry: PluginTrayEntry): string {
  return entry.snapshot.title || entry.label || entry.displayName;
}

function ToneDot({ tone }: { tone?: PluginTrayTone }) {
  const normalized = normalizeTone(tone);
  if (normalized === "idle") return null;
  return (
    <span
      aria-hidden="true"
      className="h-1.5 w-1.5 shrink-0 rounded-full"
      style={{ backgroundColor: TONE_DOT_COLOR[normalized] }}
    />
  );
}

function TrayActionButton({
  action,
  disabled,
  onClick,
}: {
  action: PluginTrayAction;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium leading-tight transition-colors disabled:opacity-50 ${actionButtonClass(action.tone)}`}
    >
      {action.label}
    </button>
  );
}

export function PluginTray({ locked = false }: { locked?: boolean }) {
  const [openPluginId, setOpenPluginId] = useState<string | null>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const { entries, visibleEntries, busyPluginId, refreshing, errors, refresh, runAction } =
    usePluginTray(openPluginId, locked);

  if (locked) return null;

  const openEntry = openPluginId
    ? entries.find((entry) => entry.pluginId === openPluginId) ?? null
    : null;
  anchorRef.current = openPluginId ? triggerRefs.current[openPluginId] ?? null : null;

  if (visibleEntries.length === 0 && !openEntry) return null;

  const openBusy = Boolean(openEntry && busyPluginId === openEntry.pluginId);
  const openError = openEntry ? errors[openEntry.pluginId] : undefined;
  const openMetrics = openEntry?.snapshot.metrics ?? [];
  const openItems = openEntry?.snapshot.items ?? [];
  const openActions = openEntry?.snapshot.actions ?? [];

  return (
    <>
      {visibleEntries.map((entry) => {
        const tone = normalizeTone(entry.snapshot.tone);
        const badge = entry.snapshot.badge?.trim() || null;
        const label = entryLabel(entry);
        const isOpen = openPluginId === entry.pluginId;
        const triggerClass = badge
          ? `ct-liquid-interactive relative inline-flex h-7 min-h-[44px] sm:min-h-0 items-center gap-1 rounded-md px-1.5 hover:bg-[var(--ct-hover)] ${TONE_TRIGGER_COLOR[tone]}`
          : tone === "idle"
            ? `${UI_TRAY_BTN} relative`
            : `ct-liquid-interactive relative flex h-7 w-7 min-h-[44px] sm:min-h-0 items-center justify-center rounded-md hover:bg-[var(--ct-hover)] ${TONE_TRIGGER_COLOR[tone]}`;

        return (
          <button
            key={entry.pluginId}
            ref={(el) => {
              triggerRefs.current[entry.pluginId] = el;
            }}
            type="button"
            data-testid={`plugin-tray-${entry.pluginId}`}
            aria-label={label}
            aria-expanded={isOpen}
            title={label}
            onClick={() => setOpenPluginId((current) => (current === entry.pluginId ? null : entry.pluginId))}
            className={triggerClass}
          >
            <PluginTrayIcon entry={entry} size={14} />
            {badge && (
              <span className="font-mono text-[11px] font-medium tabular-nums leading-none">
                {badge}
              </span>
            )}
            {tone !== "idle" && (
              <span
                aria-hidden="true"
                className={badge ? "h-1.5 w-1.5 shrink-0 rounded-full" : "pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-full"}
                style={{ backgroundColor: TONE_DOT_COLOR[tone] }}
              />
            )}
          </button>
        );
      })}

      <AnchoredPopover
        open={Boolean(openEntry && anchorRef.current)}
        anchor={anchorRef}
        placement="bottom-end"
        width={300}
        onClose={() => setOpenPluginId(null)}
      >
        {openEntry && (
          <div
            data-testid={`plugin-tray-popover-${openEntry.pluginId}`}
            className="ct-portal-menu ct-menu w-[300px]"
            aria-busy={openBusy || refreshing}
          >
            <div className="ct-menu-head">
              <div className="flex items-start justify-between gap-2 px-2 pt-1.5 pb-1">
                <div className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5 shrink-0 text-[var(--ct-muted-fg)]">
                    <PluginTrayIcon entry={openEntry} size={14} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-semibold text-[var(--ct-fg)]">
                        {entryTitle(openEntry)}
                      </span>
                      <ToneDot tone={openEntry.snapshot.tone} />
                    </div>
                    {openEntry.snapshot.subtitle && (
                      <div className="truncate text-[11px] text-[var(--ct-muted)]">
                        {openEntry.snapshot.subtitle}
                      </div>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Refresh"
                  title="Refresh"
                  disabled={openBusy || refreshing}
                  onClick={() => void refresh(true)}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)] disabled:opacity-50"
                >
                  <RefreshCw size={12} aria-hidden="true" />
                </button>
              </div>
            </div>

            {openMetrics.length > 0 && (
              <div className="grid grid-cols-2 gap-1.5 px-2 py-1.5">
                {openMetrics.map((metric, index) => (
                  <div
                    key={`${metric.label}-${index}`}
                    className="rounded-md border border-[var(--ct-border-subtle)] bg-[color-mix(in_srgb,var(--ct-hover)_45%,transparent)] px-2 py-1"
                  >
                    <div className="truncate text-[10px] uppercase tracking-wide text-[var(--ct-muted)]">
                      {metric.label}
                    </div>
                    <div className="truncate font-mono text-[12px] font-medium tabular-nums text-[var(--ct-fg)]">
                      {metric.value}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {openItems.length > 0 && (
              <>
                <div role="separator" className="ct-menu-separator" />
                <div className="max-h-60 space-y-1 overflow-y-auto px-2 py-1.5">
                  {openItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-2 rounded-md px-1.5 py-1 hover:bg-[var(--ct-hover)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <ToneDot tone={item.tone} />
                          <span className="truncate text-[12px] font-medium text-[var(--ct-fg)]">
                            {item.title}
                          </span>
                        </div>
                        {item.detail && (
                          <div className="truncate text-[11px] text-[var(--ct-muted)]">
                            {item.detail}
                          </div>
                        )}
                      </div>
                      {item.actions && item.actions.length > 0 && (
                        <div className="flex shrink-0 items-center gap-1">
                          {item.actions.map((action) => (
                            <TrayActionButton
                              key={action.id}
                              action={action}
                              disabled={openBusy}
                              onClick={() => void runAction(openEntry.pluginId, action.id, item.id)}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}

            {openError && (
              <div className="px-2 py-1">
                <InlineErrorNotice
                  role="alert"
                  description={{
                    title: `${entryTitle(openEntry)} action failed`,
                    cause: openError,
                    raw: openError,
                    actions: [],
                  }}
                />
              </div>
            )}

            {openActions.length > 0 && (
              <>
                <div role="separator" className="ct-menu-separator" />
                <div className="flex flex-wrap items-center justify-end gap-1.5 px-2 py-1.5">
                  {openActions.map((action) => (
                    <TrayActionButton
                      key={action.id}
                      action={action}
                      disabled={openBusy}
                      onClick={() => void runAction(openEntry.pluginId, action.id)}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </AnchoredPopover>
    </>
  );
}
