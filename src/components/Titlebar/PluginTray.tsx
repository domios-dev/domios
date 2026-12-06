import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, Coffee, Pin, PinOff, RefreshCw } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { UI_TRAY_BTN } from "../shared/design";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useOptionalMuxActions, useOptionalMuxSnapshot } from "../Extensions/useOptionalMux";
import type { MuxContextSnapshot } from "../Extensions/storeModel";
import type { MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { askGeneralAgent, focusTab } from "../../lib/generalAgent";
import { PluginTrayIcon } from "./pluginTrayIcon";
import {
  usePluginTray,
  type PluginTrayAction,
  type PluginTrayEntry,
  type PluginTrayTone,
} from "./usePluginTray";
import {
  KeepAwakePopoverContent,
  keepAwakeCaption,
  keepAwakeTitle,
} from "./KeepAwakeTray";
import { useKeepAwake } from "./useKeepAwake";
import {
  KEEP_AWAKE_TRAY_ID,
  togglePinnedTrayId,
  usePinnedTrayIds,
} from "./pluginTrayPinStore";

const FLYOUT_MAX_COLUMNS = 3;
const FLYOUT_TILE_WIDTH = 68;
const FLYOUT_GRID_GAP = 4;
const FLYOUT_PADDING = 12;
const FLYOUT_BORDER = 2;

const TAB_REF_RE =
  /<domios\b[^>]*?(?:\btype=["']tab["'][^>]*?\bid=["']([0-9a-fA-F-]{6,36})["']|\bid=["']([0-9a-fA-F-]{6,36})["'][^>]*?\btype=["']tab["'])[^>]*?\/?>|\bTab\s+([0-9a-fA-F]{8}(?:-[0-9a-fA-F-]{27})?)\b/g;

type CanonicalTrayTone = "idle" | "active" | "warning" | "error";

type TrayPanelState =
  | { kind: "closed" }
  | { kind: "tray" }
  | { kind: "plugin"; pluginId: string; fromTray: boolean }
  | { kind: "keep-awake" };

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

function aggregateTone(tones: readonly CanonicalTrayTone[]): CanonicalTrayTone {
  let highest: CanonicalTrayTone = "idle";
  for (const tone of tones) {
    if (TONE_SEVERITY[tone] > TONE_SEVERITY[highest]) {
      highest = tone;
    }
  }
  return highest;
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

function resolveTabTarget(
  rawId: string,
  mux: MuxContextSnapshot,
): { tabId: string; workspaceId: string | null; label: string } {
  const exact = mux.tabs[rawId];
  const matched =
    exact ??
    Object.values(mux.tabs).find(
      (tab) => tab.id === rawId || tab.id.toLowerCase().startsWith(rawId.toLowerCase()),
    );
  const tabId = matched?.id ?? rawId;
  const workspaceId =
    matched?.workspace_id ??
    mux.workspaces.find((ws) => ws.tabs.includes(tabId))?.id ??
    mux.activeWorkspaceId ??
    null;
  const title = matched?.title?.trim();
  return {
    tabId,
    workspaceId,
    label: title || `Tab ${rawId}`,
  };
}

function navigateToTab(
  tabId: string,
  workspaceId: string | null,
  muxActions: MultiplexerActionsContextType | null,
  onNavigate: () => void,
): void {
  if (workspaceId && muxActions?.selectTabByTab) {
    void muxActions.selectTabByTab(workspaceId, tabId);
  } else if (workspaceId && muxActions?.setActiveTab) {
    muxActions.setActiveWorkspace?.(workspaceId);
    muxActions.setActiveTab(workspaceId, tabId);
  } else if (muxActions?.setFocusedTab) {
    muxActions.setFocusedTab(tabId);
  } else {
    focusTab(tabId, workspaceId);
  }
  onNavigate();
}

function renderTrayText(
  text: string,
  mux: MuxContextSnapshot,
  muxActions: MultiplexerActionsContextType | null,
  onNavigate: () => void,
): ReactNode {
  TAB_REF_RE.lastIndex = 0;
  let match = TAB_REF_RE.exec(text);
  if (!match) return text;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  while (match) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const rawId = match[1] ?? match[2] ?? match[3];
    const target = resolveTabTarget(rawId, mux);
    parts.push(
      <button
        key={`tab-${key++}-${target.tabId}`}
        type="button"
        data-testid="plugin-tray-tab-link"
        data-tab-id={target.tabId}
        title={`Focus ${target.label}`}
        onClick={(event) => {
          event.stopPropagation();
          navigateToTab(target.tabId, target.workspaceId, muxActions, onNavigate);
        }}
        className="ct-plugin-tray__tab-link"
      >
        {target.label}
      </button>,
    );
    lastIndex = match.index + match[0].length;
    match = TAB_REF_RE.exec(text);
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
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

function KeepAwakeFlyoutTile({
  open,
  onOpen,
  onPin,
}: {
  open: boolean;
  onOpen: () => void;
  onPin: () => void;
}) {
  const { status } = useKeepAwake(open);
  const time = status.active && status.expires_at !== null
    ? (() => {
        const diff = status.expires_at - Date.now();
        if (diff <= 0) return null;
        const mins = Math.ceil(diff / 60000);
        return { h: Math.floor(mins / 60), m: mins % 60 };
      })()
    : null;
  const label = keepAwakeTitle(status.active, status.expires_at, time);
  const caption = keepAwakeCaption(status.active, status.expires_at, time);

  return (
    <div className="ct-plugin-tray__tile-wrap">
      <button
        type="button"
        data-testid={`plugin-tray-tile-${KEEP_AWAKE_TRAY_ID}`}
        aria-label={label}
        title={label}
        onClick={onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          onPin();
        }}
        className="ct-plugin-tray__tile"
      >
        <span
          className={`ct-plugin-tray__tile-icon ${status.active ? "text-[var(--ct-accent)]" : "text-[var(--ct-muted-fg)]"}`}
        >
          <Coffee size={16} strokeWidth={1.75} aria-hidden="true" />
          {status.active && (
            <span
              aria-hidden="true"
              className="ct-plugin-tray__tile-dot"
              style={{ backgroundColor: "var(--ct-accent)" }}
            />
          )}
        </span>
        <span
          className={`ct-plugin-tray__tile-label ${status.active ? "text-[var(--ct-fg)]" : "text-[var(--ct-muted-fg)]"}`}
        >
          {caption}
        </span>
      </button>
      <button
        type="button"
        data-testid={`plugin-tray-tile-pin-${KEEP_AWAKE_TRAY_ID}`}
        aria-label="Pin Keep Awake to titlebar"
        title="Pin Keep Awake to titlebar"
        onClick={(event) => {
          event.stopPropagation();
          onPin();
        }}
        className="ct-plugin-tray__tile-pin"
      >
        <Pin size={10} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

export function PluginTray({ locked = false }: { locked?: boolean }) {
  const [panel, setPanel] = useState<TrayPanelState>({ kind: "closed" });
  const [localError, setLocalError] = useState<{ pluginId: string; message: string } | null>(null);
  const [askingGeneral, setAskingGeneral] = useState(false);
  const pinnedIds = usePinnedTrayIds();
  const chevronRef = useRef<HTMLButtonElement | null>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const mux = useOptionalMuxSnapshot();
  const muxActions = useOptionalMuxActions();

  const openPluginId = panel.kind === "plugin" ? panel.pluginId : null;
  const { entries, visibleEntries, busyPluginId, refreshing, errors, refreshPlugin, runAction } =
    usePluginTray(openPluginId, locked);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const keepAwakePinned = pinnedSet.has(KEEP_AWAKE_TRAY_ID);
  const keepAwakeInTray = !locked && !keepAwakePinned;

  const pinnedEntries = useMemo(
    () => visibleEntries.filter((entry) => pinnedSet.has(entry.pluginId)),
    [pinnedSet, visibleEntries],
  );
  const unpinnedEntries = useMemo(
    () => visibleEntries.filter((entry) => !pinnedSet.has(entry.pluginId)),
    [pinnedSet, visibleEntries],
  );

  const hiddenCount = unpinnedEntries.length + (keepAwakeInTray ? 1 : 0);

  const togglePin = useCallback((id: string) => {
    togglePinnedTrayId(id);
  }, []);

  const closePanel = useCallback(() => {
    setLocalError(null);
    setPanel({ kind: "closed" });
  }, []);

  const handleTrayAction = useCallback(
    async (entry: PluginTrayEntry, action: PluginTrayAction, itemId?: string) => {
      setLocalError(null);
      if (action.id === "ask-general") {
        const rawPrompt =
          typeof action.args?.prompt === "string"
            ? action.args.prompt
            : typeof action.prompt === "string"
              ? action.prompt
              : "";
        const prompt =
          rawPrompt.trim() ||
          `Help me choose, install, or configure local options for ${entry.displayName}. Current status: ${entry.snapshot.subtitle || entry.displayName}.`;
        setAskingGeneral(true);
        try {
          await askGeneralAgent({ workspaces: mux.workspaces, tabs: mux.tabs }, prompt);
          closePanel();
        } catch (err) {
          setLocalError({
            pluginId: entry.pluginId,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          setAskingGeneral(false);
        }
        return;
      }
      await runAction(entry.pluginId, action.id, itemId);
    },
    [closePanel, mux.tabs, mux.workspaces, runAction],
  );

  // Close the tray flyout cleanly if the last hidden item gets pinned or disappears.
  useEffect(() => {
    if (panel.kind === "tray" && hiddenCount === 0) {
      setPanel({ kind: "closed" });
    }
    if (panel.kind === "keep-awake" && keepAwakePinned) {
      setPanel({ kind: "closed" });
    }
  }, [hiddenCount, keepAwakePinned, panel.kind]);

  if (locked) return null;

  const openEntry = openPluginId
    ? entries.find((entry) => entry.pluginId === openPluginId) ?? null
    : null;

  if (visibleEntries.length === 0 && !openEntry && !keepAwakeInTray) return null;

  const showChevron =
    hiddenCount > 0 ||
    (panel.kind === "plugin" && panel.fromTray) ||
    panel.kind === "keep-awake";

  const hiddenTones: CanonicalTrayTone[] = unpinnedEntries.map((entry) =>
    normalizeTone(entry.snapshot.tone),
  );
  const trayTone = aggregateTone(hiddenTones);
  const isTrayOpen = panel.kind === "tray";
  const isFromTrayDetailOpen =
    (panel.kind === "plugin" && panel.fromTray) || panel.kind === "keep-awake";

  if (panel.kind === "tray" || panel.kind === "keep-awake") {
    anchorRef.current = chevronRef.current;
  } else if (panel.kind === "plugin") {
    anchorRef.current = panel.fromTray
      ? (chevronRef.current ?? triggerRefs.current[panel.pluginId] ?? null)
      : (triggerRefs.current[panel.pluginId] ?? chevronRef.current);
  } else {
    anchorRef.current = null;
  }

  const openBusy = Boolean(openEntry && (busyPluginId === openEntry.pluginId || askingGeneral));
  const openError = openEntry
    ? (localError?.pluginId === openEntry.pluginId ? localError.message : undefined) ?? errors[openEntry.pluginId]
    : undefined;
  const openMetrics = openEntry?.snapshot.metrics ?? [];
  const openItems = openEntry?.snapshot.items ?? [];
  const openActions = (openEntry?.snapshot.actions ?? []).filter((action) => action.id !== "refresh");
  const openIsPinned = Boolean(openEntry && pinnedSet.has(openEntry.pluginId));
  const flyoutColumns = Math.max(1, Math.min(FLYOUT_MAX_COLUMNS, hiddenCount));
  const flyoutWidth =
    flyoutColumns * FLYOUT_TILE_WIDTH +
    (flyoutColumns - 1) * FLYOUT_GRID_GAP +
    FLYOUT_PADDING +
    FLYOUT_BORDER;

  const hiddenTitles = [
    ...unpinnedEntries.map((entry) => entryTitle(entry)),
    ...(keepAwakeInTray ? ["Keep Awake"] : []),
  ];

  return (
    <>
      {showChevron && (
        <button
          ref={chevronRef}
          type="button"
          data-testid="plugin-tray-toggle"
          aria-label={`Plugin tray (${hiddenCount})`}
          aria-expanded={isTrayOpen || isFromTrayDetailOpen}
          title={hiddenTitles.length > 0 ? `Plugin tray · ${hiddenTitles.join(", ")}` : "Plugin tray"}
          onClick={() =>
            setPanel((current) =>
              current.kind === "tray" ||
              current.kind === "keep-awake" ||
              (current.kind === "plugin" && current.fromTray)
                ? { kind: "closed" }
                : { kind: "tray" },
            )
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
        open={isTrayOpen && hiddenCount > 0 && Boolean(chevronRef.current)}
        anchor={chevronRef}
        placement="bottom-end"
        width={flyoutWidth}
        onClose={closePanel}
      >
        {isTrayOpen && hiddenCount > 0 && (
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
              {keepAwakeInTray && (
                <KeepAwakeFlyoutTile
                  open={isTrayOpen}
                  onOpen={() => setPanel({ kind: "keep-awake" })}
                  onPin={() => togglePin(KEEP_AWAKE_TRAY_ID)}
                />
              )}
            </div>
          </div>
        )}
      </AnchoredPopover>

      <AnchoredPopover
        open={panel.kind === "keep-awake" && Boolean(chevronRef.current)}
        anchor={chevronRef}
        placement="bottom-end"
        width={260}
        onClose={closePanel}
      >
        {panel.kind === "keep-awake" && (
          <KeepAwakePopoverContent
            open
            pinned={false}
            onBack={hiddenCount > 0 ? () => setPanel({ kind: "tray" }) : undefined}
            onTogglePin={() => togglePin(KEEP_AWAKE_TRAY_ID)}
          />
        )}
      </AnchoredPopover>

      <AnchoredPopover
        open={panel.kind === "plugin" && Boolean(openEntry && anchorRef.current)}
        anchor={anchorRef}
        placement="bottom-end"
        width={336}
        onClose={closePanel}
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
                  {panel.kind === "plugin" && panel.fromTray && hiddenCount > 0 && (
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
                    onClick={() => void refreshPlugin(openEntry.pluginId)}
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
                        {renderTrayText(metric.value, mux, muxActions, closePanel)}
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
                            {renderTrayText(item.detail, mux, muxActions, closePanel)}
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
                              onClick={() => void handleTrayAction(openEntry, action, item.id)}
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
                      onClick={() => void handleTrayAction(openEntry, action)}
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
