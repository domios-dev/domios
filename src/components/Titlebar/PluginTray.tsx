import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, Pin, PinOff, RefreshCw } from "lucide-react";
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

const PINNED_STORAGE_KEY = "domios.pluginTray.pinned";
const MAX_PINNED_PLUGINS = 32;
const FLYOUT_MAX_COLUMNS = 3;
const FLYOUT_TILE_WIDTH = 68;
const FLYOUT_GRID_GAP = 4;
const FLYOUT_PADDING = 12;
const FLYOUT_BORDER = 2;

type CanonicalTrayTone = "idle" | "active" | "warning" | "error";

type TrayPanelState =
  | { kind: "closed" }
  | { kind: "tray" }
  | { kind: "plugin"; pluginId: string; fromTray: boolean };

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

const TONE_SEVERITY: Record<CanonicalTrayTone, number> = {
  idle: 0,
  active: 1,
  warning: 2,
  error: 3,
};

function aggregateTone(entries: readonly PluginTrayEntry[]): CanonicalTrayTone {
  let highest: CanonicalTrayTone = "idle";
  for (const entry of entries) {
    const tone = normalizeTone(entry.snapshot.tone);
    if (TONE_SEVERITY[tone] > TONE_SEVERITY[highest]) {
      highest = tone;
    }
  }
  return highest;
}

function readPinnedPluginIds(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() && !seen.has(item)) {
        seen.add(item);
        ids.push(item);
        if (ids.length >= MAX_PINNED_PLUGINS) break;
      }
    }
    return ids;
  } catch {
    return [];
  }
}

function writePinnedPluginIds(ids: readonly string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids.slice(0, MAX_PINNED_PLUGINS)));
  } catch {
    // Ignore storage quota / private mode failures.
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
      return "ct-plugin-tray__action ct-plugin-tray__action--active";
    case "warning":
      return "ct-plugin-tray__action ct-plugin-tray__action--warning";
    case "error":
      return "ct-plugin-tray__action ct-plugin-tray__action--error";
    default:
      return "ct-plugin-tray__action";
  }
}

function entryLabel(entry: PluginTrayEntry): string {
  return entry.snapshot.tooltip || entry.snapshot.title || entry.label || entry.displayName;
}

function entryTitle(entry: PluginTrayEntry): string {
  return entry.snapshot.title || entry.label || entry.displayName;
}

function entryTileCaption(entry: PluginTrayEntry): string {
  return entry.snapshot.badge?.trim() || entry.label || entry.displayName;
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
      className={actionButtonClass(action.tone)}
    >
      {action.label}
    </button>
  );
}

export function PluginTray({ locked = false }: { locked?: boolean }) {
  const [panel, setPanel] = useState<TrayPanelState>({ kind: "closed" });
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedPluginIds());
  const chevronRef = useRef<HTMLButtonElement | null>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const anchorRef = useRef<HTMLButtonElement | null>(null);

  const openPluginId = panel.kind === "plugin" ? panel.pluginId : null;
  const { entries, visibleEntries, busyPluginId, refreshing, errors, refresh, runAction } =
    usePluginTray(openPluginId, locked);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const pinnedEntries = useMemo(
    () => visibleEntries.filter((entry) => pinnedSet.has(entry.pluginId)),
    [pinnedSet, visibleEntries],
  );
  const unpinnedEntries = useMemo(
    () => visibleEntries.filter((entry) => !pinnedSet.has(entry.pluginId)),
    [pinnedSet, visibleEntries],
  );

  const togglePin = useCallback((pluginId: string) => {
    setPinnedIds((current) => {
      const next = current.includes(pluginId)
        ? current.filter((id) => id !== pluginId)
        : [...current, pluginId].slice(0, MAX_PINNED_PLUGINS);
      writePinnedPluginIds(next);
      return next;
    });
  }, []);

  // Close the tray flyout cleanly if the last unpinned plugin gets pinned or hidden.
  useEffect(() => {
    if (panel.kind === "tray" && unpinnedEntries.length === 0) {
      setPanel({ kind: "closed" });
    }
  }, [panel.kind, unpinnedEntries.length]);

  if (locked) return null;

  const openEntry = openPluginId
    ? entries.find((entry) => entry.pluginId === openPluginId) ?? null
    : null;

  if (visibleEntries.length === 0 && !openEntry) return null;

  const showChevron = unpinnedEntries.length > 0 || (panel.kind === "plugin" && panel.fromTray);
  const trayTone = aggregateTone(unpinnedEntries);
  const isTrayOpen = panel.kind === "tray";
  const isFromTrayDetailOpen = panel.kind === "plugin" && panel.fromTray;

  if (panel.kind === "tray") {
    anchorRef.current = chevronRef.current;
  } else if (panel.kind === "plugin") {
    anchorRef.current = panel.fromTray
      ? (chevronRef.current ?? triggerRefs.current[panel.pluginId] ?? null)
      : (triggerRefs.current[panel.pluginId] ?? chevronRef.current);
  } else {
    anchorRef.current = null;
  }

  const openBusy = Boolean(openEntry && busyPluginId === openEntry.pluginId);
  const openError = openEntry ? errors[openEntry.pluginId] : undefined;
  const openMetrics = openEntry?.snapshot.metrics ?? [];
  const openItems = openEntry?.snapshot.items ?? [];
  const openActions = openEntry?.snapshot.actions ?? [];
  const openIsPinned = Boolean(openEntry && pinnedSet.has(openEntry.pluginId));
  const flyoutColumns = Math.max(1, Math.min(FLYOUT_MAX_COLUMNS, unpinnedEntries.length));
  const flyoutWidth = flyoutColumns * FLYOUT_TILE_WIDTH + (flyoutColumns - 1) * FLYOUT_GRID_GAP + FLYOUT_PADDING + FLYOUT_BORDER;

  return (
    <>
      {showChevron && (
        <button
          ref={chevronRef}
          type="button"
          data-testid="plugin-tray-toggle"
          aria-label={`Plugin tray (${unpinnedEntries.length})`}
          aria-expanded={isTrayOpen || isFromTrayDetailOpen}
          title={
            unpinnedEntries.length > 0
              ? `Plugin tray · ${unpinnedEntries.map((entry) => entryTitle(entry)).join(", ")}`
              : "Plugin tray"
          }
          onClick={() =>
            setPanel((current) => (current.kind === "tray" || (current.kind === "plugin" && current.fromTray)
              ? { kind: "closed" }
              : { kind: "tray" }))
          }
          className={`${UI_TRAY_BTN} relative ${isTrayOpen || isFromTrayDetailOpen ? "bg-[var(--ct-hover)] text-[var(--ct-fg)]" : ""}`}
        >
          <ChevronDown
            size={14}
            strokeWidth={1.85}
            aria-hidden="true"
            className={`transition-transform duration-150 ${isTrayOpen ? "rotate-180" : ""}`}
          />
          {trayTone !== "idle" && (
            <span
              data-testid="plugin-tray-toggle-dot"
              aria-hidden="true"
              className="pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: TONE_DOT_COLOR[trayTone] }}
            />
          )}
        </button>
      )}

      {pinnedEntries.map((entry) => {
        const tone = normalizeTone(entry.snapshot.tone);
        const badge = entry.snapshot.badge?.trim() || null;
        const label = entryLabel(entry);
        const isOpen = panel.kind === "plugin" && panel.pluginId === entry.pluginId;
        const openClass = isOpen ? "bg-[var(--ct-hover)]" : "";
        const triggerClass = badge
          ? `ct-liquid-interactive relative inline-flex h-7 min-h-[44px] sm:min-h-0 items-center gap-1 rounded-md px-1.5 hover:bg-[var(--ct-hover)] ${TONE_TRIGGER_COLOR[tone]} ${openClass}`
          : tone === "idle"
            ? `${UI_TRAY_BTN} relative ${openClass}`
            : `ct-liquid-interactive relative flex h-7 w-7 min-h-[44px] sm:min-h-0 items-center justify-center rounded-md hover:bg-[var(--ct-hover)] ${TONE_TRIGGER_COLOR[tone]} ${openClass}`;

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
            title={`${label} (right-click to unpin)`}
            onClick={() =>
              setPanel((current) =>
                current.kind === "plugin" && current.pluginId === entry.pluginId
                  ? { kind: "closed" }
                  : { kind: "plugin", pluginId: entry.pluginId, fromTray: false },
              )
            }
            onContextMenu={(event) => {
              event.preventDefault();
              togglePin(entry.pluginId);
            }}
            className={triggerClass}
          >
            <PluginTrayIcon entry={entry} size={14} />
            {badge && (
              <span className="max-w-[54px] truncate text-[10.5px] font-medium tabular-nums leading-none">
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
        open={isTrayOpen && unpinnedEntries.length > 0 && Boolean(chevronRef.current)}
        anchor={chevronRef}
        placement="bottom-end"
        width={flyoutWidth}
        onClose={() => setPanel({ kind: "closed" })}
      >
        {isTrayOpen && unpinnedEntries.length > 0 && (
          <div
            data-testid="plugin-tray-flyout"
            role="region"
            aria-label="Plugin tray"
            className="ct-portal-menu ct-menu ct-plugin-tray__flyout box-border w-full"
          >
            <div
              className="ct-plugin-tray__grid"
              style={{ gridTemplateColumns: `repeat(${flyoutColumns}, ${FLYOUT_TILE_WIDTH}px)` }}
            >
              {unpinnedEntries.map((entry) => {
                const tone = normalizeTone(entry.snapshot.tone);
                const label = entryLabel(entry);
                const caption = entryTileCaption(entry);
                const title = entryTitle(entry);
                return (
                  <div key={entry.pluginId} className="ct-plugin-tray__tile-wrap">
                    <button
                      type="button"
                      data-testid={`plugin-tray-tile-${entry.pluginId}`}
                      aria-label={label}
                      title={label}
                      onClick={() =>
                        setPanel({ kind: "plugin", pluginId: entry.pluginId, fromTray: true })
                      }
                      onContextMenu={(event) => {
                        event.preventDefault();
                        togglePin(entry.pluginId);
                      }}
                      className="ct-plugin-tray__tile"
                    >
                      <span className={`ct-plugin-tray__tile-icon ${TONE_TRIGGER_COLOR[tone]}`}>
                        <PluginTrayIcon entry={entry} size={16} />
                        {tone !== "idle" && (
                          <span
                            aria-hidden="true"
                            className="ct-plugin-tray__tile-dot"
                            style={{ backgroundColor: TONE_DOT_COLOR[tone] }}
                          />
                        )}
                      </span>
                      <span
                        className={`ct-plugin-tray__tile-label ${tone === "idle" ? "text-[var(--ct-muted-fg)]" : "text-[var(--ct-fg)]"}`}
                      >
                        {caption}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid={`plugin-tray-tile-pin-${entry.pluginId}`}
                      aria-label={`Pin ${title} to titlebar`}
                      title={`Pin ${title} to titlebar`}
                      onClick={(event) => {
                        event.stopPropagation();
                        togglePin(entry.pluginId);
                      }}
                      className="ct-plugin-tray__tile-pin"
                    >
                      <Pin size={10} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </AnchoredPopover>

      <AnchoredPopover
        open={panel.kind === "plugin" && Boolean(openEntry && anchorRef.current)}
        anchor={anchorRef}
        placement="bottom-end"
        width={336}
        onClose={() => setPanel({ kind: "closed" })}
      >
        {openEntry && (
          <div
            data-testid={`plugin-tray-popover-${openEntry.pluginId}`}
            className="ct-portal-menu ct-menu box-border w-full"
            aria-busy={openBusy || refreshing}
          >
            <div className="ct-menu-head">
              <div className="flex items-start justify-between gap-2 px-2.5 pt-2 pb-1.5">
                <div className="flex min-w-0 items-start gap-2">
                  {panel.kind === "plugin" && panel.fromTray && unpinnedEntries.length > 0 && (
                    <button
                      type="button"
                      data-testid="plugin-tray-back"
                      aria-label="Back to plugin tray"
                      title="Back to plugin tray"
                      onClick={() => setPanel({ kind: "tray" })}
                      className="-ml-1 inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ct-muted-fg)] transition-colors hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
                    >
                      <ChevronLeft size={14} aria-hidden="true" />
                    </button>
                  )}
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
                      <div
                        title={openEntry.snapshot.subtitle}
                        className="mt-0.5 line-clamp-2 break-words text-[11px] leading-4 text-[var(--ct-muted-fg)]"
                      >
                        {openEntry.snapshot.subtitle}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    data-testid={`plugin-tray-pin-${openEntry.pluginId}`}
                    aria-label={openIsPinned ? "Unpin from titlebar" : "Pin to titlebar"}
                    aria-pressed={openIsPinned}
                    title={openIsPinned ? "Unpin from titlebar" : "Pin to titlebar"}
                    onClick={() => togglePin(openEntry.pluginId)}
                    className={`inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--ct-hover)] ${
                      openIsPinned
                        ? "text-[var(--ct-accent)]"
                        : "text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)]"
                    }`}
                  >
                    {openIsPinned
                      ? <PinOff size={12} aria-hidden="true" />
                      : <Pin size={12} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    aria-label="Refresh"
                    title="Refresh"
                    disabled={openBusy || refreshing}
                    onClick={() => void refresh(true)}
                    className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ct-muted-fg)] transition-colors hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)] disabled:cursor-default disabled:opacity-50"
                  >
                    <RefreshCw size={12} aria-hidden="true" className={refreshing ? "animate-spin" : undefined} />
                  </button>
                </div>
              </div>
            </div>

            {openMetrics.length > 0 && (
              <div className="grid grid-cols-2 gap-1.5 px-2.5 py-2">
                {openMetrics.map((metric, index) => {
                  const spanFull = openMetrics.length > 1 && openMetrics.length % 2 === 1 && index === openMetrics.length - 1;
                  return (
                    <div
                      key={`${metric.label}-${index}`}
                      className={`rounded-md border border-[color-mix(in_srgb,var(--ct-fg)_8%,transparent)] bg-[color-mix(in_srgb,var(--ct-fg)_3.5%,transparent)] px-2.5 py-1.5${spanFull ? " col-span-2" : ""}`}
                    >
                      <div className="truncate text-[10px] font-medium uppercase tracking-wide text-[var(--ct-muted)]">
                        {metric.label}
                      </div>
                      <div
                        title={metric.value}
                        className="mt-0.5 line-clamp-2 break-words text-[12px] font-medium tabular-nums leading-4 text-[var(--ct-fg)]"
                      >
                        {metric.value}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {openItems.length > 0 && (
              <>
                <div role="separator" className="ct-menu-separator" />
                <div className="max-h-60 space-y-1 overflow-y-auto px-2.5 py-1.5">
                  {openItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2.5 rounded-md px-2 py-1.5 transition-colors hover:bg-[var(--ct-hover)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <ToneDot tone={item.tone} />
                          <span className="truncate text-[12px] font-medium text-[var(--ct-fg)]">
                            {item.title}
                          </span>
                        </div>
                        {item.detail && (
                          <div
                            title={item.detail}
                            className="mt-0.5 line-clamp-2 break-words text-[11px] leading-4 text-[var(--ct-muted-fg)]"
                          >
                            {item.detail}
                          </div>
                        )}
                      </div>
                      {item.actions && item.actions.length > 0 && (
                        <div className="flex shrink-0 items-center gap-1.5">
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
              <div className="px-2.5 py-1.5">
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
                <div className="flex flex-wrap items-center justify-end gap-1.5 px-2.5 py-2">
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
