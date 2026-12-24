import { useEffect, useRef, useState } from "react";
import { ChevronLeft, Coffee, Pin, PinOff } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { UI_TRAY_BTN } from "../shared/design";
import { LiquidToggleTrack, useLiquidTravel } from "../shared/LiquidToggle";
import { Segmented } from "../shared/Segmented";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useKeepAwake } from "./useKeepAwake";
import { KEEP_AWAKE_TRAY_ID, togglePinnedTrayId, usePinnedTrayIds } from "./pluginTrayPinStore";
import { msg, t } from "../../i18n";

const PRESETS = [
  { value: "inf", label: "∞", title: msg("Indefinitely"), secs: null },
  { value: "1h", label: msg("1h"), title: msg("1 hour"), secs: 3600 },
  { value: "2h", label: msg("2h"), title: msg("2 hours"), secs: 7200 },
  { value: "4h", label: msg("4h"), title: msg("4 hours"), secs: 14400 },
  { value: "8h", label: msg("8h"), title: msg("8 hours"), secs: 28800 },
  { value: "12h", label: msg("12h"), title: msg("12 hours"), secs: 43200 },
] as const;

type PresetValue = (typeof PRESETS)[number]["value"];

function clockParts(expiresAt: number): { h: number; m: number } | null {
  const diff = expiresAt - Date.now();
  if (diff <= 0) return null;
  const totalMins = Math.ceil(diff / 60000);
  return { h: Math.floor(totalMins / 60), m: totalMins % 60 };
}

export function keepAwakeTitle(active: boolean, expiresAt: number | null, time: { h: number; m: number } | null): string {
  if (!active) return t("Keep Awake");
  if (expiresAt === null) return t("Keep Awake: Indefinitely");
  return time ? t("Keep Awake: {time}", { time: `${time.h}:${String(time.m).padStart(2, "0")}` }) : t("Keep Awake: expiring…");
}

export function keepAwakeCaption(active: boolean, expiresAt: number | null, time: { h: number; m: number } | null): string {
  if (!active) return t("Awake");
  if (expiresAt === null) return "∞";
  return time ? `${time.h}:${String(time.m).padStart(2, "0")}` : "0:00";
}

export function KeepAwakePopoverView({
  keepAwake,
  pinned,
  onTogglePin,
  onBack,
}: {
  keepAwake: ReturnType<typeof useKeepAwake>;
  pinned?: boolean;
  onTogglePin?: () => void;
  onBack?: () => void;
}) {
  const { status, displaySleep, error, pending, change } = keepAwake;
  const [picked, setPicked] = useState<PresetValue>("inf");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!status.active || status.expires_at === null) return;
    let id: ReturnType<typeof setInterval> | null = null;
    const stop = () => { if (id !== null) { clearInterval(id); id = null; } };
    const sync = () => {
      stop();
      if (document.visibilityState === "hidden") return;
      id = setInterval(() => setTick((t) => t + 1), 500);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") stop();
      else { setTick((t) => t + 1); sync(); }
    };
    sync();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status.active, status.expires_at]);

  const {
    flip: flipDisplay,
    travel: displayTravel,
    finishTravel: finishDisplayTravel,
  } = useLiquidTravel(displaySleep, (display) => { void change({ kind: "display", display }); });

  // The strip follows status where it can: a countdown drifts off its preset, so a
  // session begun elsewhere keeps this window's last pick; the header clock rules time.
  useEffect(() => {
    if (status.active && status.expires_at === null) setPicked("inf");
  }, [status.active, status.expires_at]);

  const onPick = async (value: PresetValue) => {
    const preset = PRESETS.find((option) => option.value === value);
    if (preset && await change({ kind: "start", seconds: preset.secs, display: displaySleep })) setPicked(value);
  };

  const timed = status.active && status.expires_at !== null;
  const time = timed ? clockParts(status.expires_at!) : null;
  const colonOn = tick % 2 === 0;

  return (
    <div
      data-testid="keepawake-popover"
      className="ct-portal-menu ct-menu box-border w-full"
      aria-busy={pending}
    >
      <div className="ct-menu-head">
        <div className="flex min-w-0 items-center justify-between gap-2 px-2 pt-1.5 pb-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {onBack && (
              <button
                type="button"
                data-testid="plugin-tray-back"
                aria-label="Back to plugin tray"
                title="Back to plugin tray"
                onClick={onBack}
                className="-ml-1 inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ct-muted-fg)] transition-colors hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
            )}
            <span className="text-[13px] font-semibold text-[var(--ct-fg)]">Keep Awake</span>
            {status.active && (
              <>
                <span className="text-[11px] text-[var(--ct-muted)]">—</span>
                <span className="font-mono text-[13px] font-semibold tabular-nums leading-none text-[var(--ct-accent)]">
                  {status.expires_at === null ? "∞" : time ? (
                    <>
                      {time.h}
                      <span style={{ opacity: colonOn ? 1 : 0.25, transition: "opacity 120ms" }}>:</span>
                      {String(time.m).padStart(2, "0")}
                    </>
                  ) : "0:00"}
                </span>
              </>
            )}
          </div>
          {onTogglePin && (
            <button
              type="button"
              data-testid={`plugin-tray-pin-${KEEP_AWAKE_TRAY_ID}`}
              aria-label={pinned ? t("Unpin from titlebar") : t("Pin to titlebar")}
              aria-pressed={Boolean(pinned)}
              title={pinned ? t("Unpin from titlebar") : t("Pin to titlebar")}
              onClick={onTogglePin}
              className={`inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--ct-hover)] ${
                pinned
                  ? "text-[var(--ct-accent)]"
                  : "text-[var(--ct-muted-fg)] hover:text-[var(--ct-fg)]"
              }`}
            >
              {pinned ? <PinOff size={12} aria-hidden="true" /> : <Pin size={12} aria-hidden="true" />}
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 px-1 py-1">
        <button
          type="button"
          className="ct-keepawake-off"
          aria-pressed={!status.active}
          title="Off"
          aria-label="Turn keep awake off"
          disabled={pending}
          onClick={() => void change({ kind: "stop" })}
        >
          ✕
        </button>
        <Segmented
          aria-label={t("Keep awake duration")}
          className={`flex-1${status.active ? "" : " ct-segmented-idle"}`}
          height={26}
          value={picked}
          onChange={onPick}
          options={PRESETS.map((p) => ({ value: p.value, label: p.label === "∞" ? p.label : t(p.label), title: t(p.title), disabled: pending }))}
        />
      </div>

      {error != null && <div className="px-2 py-1">
        <InlineErrorNotice role="alert" description={{ title: t("Keep Awake could not be updated"), cause: error, raw: error, actions: [] }} />
      </div>}

      <div role="separator" className="ct-menu-separator" />

      <button
        type="button"
        role="switch"
        aria-checked={displaySleep}
        disabled={pending}
        onClick={flipDisplay}
        className="ct-menu-row"
      >
        <span className="min-w-0 flex-1">
          <span className="block">Keep display awake</span>
          <span className="ct-menu-row__description">
            {displaySleep ? t("Display stays on") : t("Display can sleep")}
          </span>
        </span>
        <LiquidToggleTrack
          checked={displaySleep}
          travel={displayTravel}
          onTravelEnd={finishDisplayTravel}
        />
      </button>
    </div>
  );
}

export function KeepAwakePopoverContent({
  open,
  pinned,
  onTogglePin,
  onBack,
}: {
  open: boolean;
  pinned?: boolean;
  onTogglePin?: () => void;
  onBack?: () => void;
}) {
  const keepAwake = useKeepAwake(open);
  return <KeepAwakePopoverView keepAwake={keepAwake} pinned={pinned} onTogglePin={onTogglePin} onBack={onBack} />;
}

function PinnedKeepAwakeTray() {
  const [open, setOpen] = useState(false);
  const keepAwake = useKeepAwake(open);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { status } = keepAwake;
  const timed = status.active && status.expires_at !== null;
  const time = timed ? clockParts(status.expires_at!) : null;
  const titleText = keepAwakeTitle(status.active, status.expires_at, time);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="keepawake-tray"
        onClick={() => setOpen((v) => !v)}
        onContextMenu={(event) => {
          event.preventDefault();
          togglePinnedTrayId(KEEP_AWAKE_TRAY_ID);
        }}
        title={titleText}
        aria-label={titleText}
        aria-pressed={status.active}
        className={
          status.active
            ? `ct-liquid-interactive flex items-center justify-center w-7 h-7 min-h-[44px] sm:min-h-0 rounded-md text-[var(--ct-accent)] hover:bg-[var(--ct-hover)] ${open ? "bg-[var(--ct-hover)]" : ""}`
            : `${UI_TRAY_BTN} ${open ? "bg-[var(--ct-hover)] text-[var(--ct-fg)]" : ""}`
        }
      >
        <Coffee size={14} />
      </button>

      <AnchoredPopover open={open} anchor={triggerRef} placement="bottom-end" width={260} onClose={() => setOpen(false)}>
        <KeepAwakePopoverView
          pinned
          keepAwake={keepAwake}
          onTogglePin={() => togglePinnedTrayId(KEEP_AWAKE_TRAY_ID)}
        />
      </AnchoredPopover>
    </>
  );
}

export function KeepAwakeTray() {
  const pinnedIds = usePinnedTrayIds();
  if (!pinnedIds.includes(KEEP_AWAKE_TRAY_ID)) return null;
  return <PinnedKeepAwakeTray />;
}
