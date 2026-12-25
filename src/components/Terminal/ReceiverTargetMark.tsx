import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PluginIcon } from "../Extensions/PluginIcon";
import {
  pluginTabMenuEntries,
  runPluginTabMenuItem,
  type PluginTabMenuEntry,
  type PluginTabMenuState,
} from "../../lib/pluginTabMenu";

import { GlancePopover } from "../Extensions/GlancePopover";
import { invalidatePluginBubble, subscribePluginBubble, type BubbleData } from "../../lib/pluginBubbleCache";

import { ensurePluginSnapshot, usePluginSnapshotStore } from "../../lib/pluginSnapshotStore";
import { supportsPluginBubble } from "../../lib/pluginBubbleModel";
import { t } from "../../i18n";

export type ReceiverTargetMarkSurface = "composer" | "header";

export function receiverTargetEntries(menu: PluginTabMenuState, tabId: string): PluginTabMenuEntry[] {
  const seen = new Set<string>();
  return pluginTabMenuEntries(menu, tabId).filter((entry) => {
    if (entry.action !== "receiverTarget" || !entry.checked || seen.has(entry.pluginId)) return false;
    seen.add(entry.pluginId);
    return true;
  });
}

function compactBubbleMetric(bubble: BubbleData | null, pluginId: string): string | null {
  if (!bubble?.label) return null;
  const trimmed = bubble.label.trim();
  if (!trimmed) return null;
  const escaped = pluginId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = trimmed.replace(new RegExp(`^${escaped}\\s+`, "i"), "").trim();
  if (!stripped || stripped.toLowerCase() === pluginId.toLowerCase()) return null;
  return stripped;
}

function ReceiverTargetMarkButton({ entry, tabId, surface, supportsBubble }: {
  entry: PluginTabMenuEntry;
  supportsBubble: boolean;
  tabId: string;
  surface: ReceiverTargetMarkSurface;
}) {
  const [detaching, setDetaching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [bubble, setBubble] = useState<BubbleData | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const ctx = useMemo(() => ({ tabId }), [tabId]);
  const close = useCallback(() => { setOpen(false); setPinned(false); }, []);
  const receiverName = entry.pluginId || t("Unknown receiver");
  useEffect(() => {
    setBubble(null);
    if (!supportsBubble) return;
    const subscription = subscribePluginBubble(entry.pluginId, null, tabId, true, setBubble);
    return () => subscription.unsubscribe();
  }, [entry.pluginId, tabId, supportsBubble]);
  const show = () => {
    if (!open && supportsBubble) invalidatePluginBubble(entry.pluginId, null);
    setOpen(true);
  };
  const metric = compactBubbleMetric(bubble, entry.pluginId);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-testid={`receiver-target-mark-button-${surface}-${entry.pluginId}`}
        data-receiver-plugin-id={entry.pluginId}
        aria-label={metric ? t("Show {receiver} receiver status ({metric})", { receiver: receiverName, metric }) : t("Show {receiver} receiver status", { receiver: receiverName })}
        title={bubble?.tooltip ?? undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerEnter={show}
        onClick={() => { show(); setPinned(true); }}
        className={`ct-liquid-interactive relative inline-flex h-7 items-center justify-center rounded-full border ${metric ? "gap-1.5 px-2" : "w-7"}`}
        style={{ color: entry.iconColor ?? "var(--ct-accent, #58a6ff)", borderColor: "color-mix(in srgb, currentColor 34%, transparent)", background: "color-mix(in srgb, currentColor 10%, transparent)" }}
      >
        <PluginIcon plugin={{ id: entry.pluginId, icon_svg: entry.iconSvg, icon_color: entry.iconColor }} size={16} />
        {metric && <span className="text-[11px] font-medium leading-none tabular-nums" style={{ color: "var(--ct-fg)" }}>{metric}</span>}
        {(bubble?.tone === "warn" || bubble?.tone === "danger") && (
          <span role="status" aria-label={bubble.tooltip ?? t("Receiver needs attention")} className="absolute right-0 top-0 h-1.5 w-1.5 rounded-full" style={{ background: "var(--ct-err, #ef4444)", boxShadow: "0 0 0 2px var(--ct-bg-elev)" }} />
        )}
      </button>
      {open && <GlancePopover
        pluginId={entry.pluginId}
        displayName={receiverName}
        anchor={trigger}
        ctx={ctx}
        hoverOnly={!pinned}
        onClose={close}
        onOpenSettings={(id) => window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: `view:${id}` } }))}
        footer={<div className="mt-3 border-t pt-2" style={{ borderColor: "var(--ct-border-default)" }}>
          {error && <InlineErrorNotice error={error} operation="changing the recipient" blocking />}
          <button type="button" disabled={detaching} onClick={() => {
            setDetaching(true);
            void runPluginTabMenuItem(entry, tabId).then(close).catch((failure) => setError(String(failure))).finally(() => setDetaching(false));
          }} className="text-xs" style={{ color: "var(--ct-muted)" }}>{t("Detach {receiver} receiver from this tab", { receiver: receiverName })}</button>
        </div>}
      />}
    </>
  );
}

export function ReceiverTargetMarks({
  menu,
  tabId,
  surface,
}: {
  menu: PluginTabMenuState;
  tabId: string;
  surface: ReceiverTargetMarkSurface;
}) {
  const { snapshot } = usePluginSnapshotStore();
  useEffect(() => {
    const controller = new AbortController();
    void ensurePluginSnapshot({ background: true, signal: controller.signal }).catch(() => {});
    return () => controller.abort();
  }, [tabId]);
  const entries = receiverTargetEntries(menu, tabId);
  if (surface !== "header" || entries.length === 0) return null;

  return (
    <div
      data-testid={`receiver-target-marks-${surface}`}
      role="group"
      aria-label="Active receivers"
      className="flex min-w-0 flex-wrap items-center gap-1"
    >
      {entries.map((entry) => (
        <ReceiverTargetMarkButton
          key={`${entry.pluginId}-${entry.itemId}`}
          entry={entry}
          supportsBubble={supportsPluginBubble(snapshot.plugins.find((plugin) => plugin.id === entry.pluginId))}
          tabId={tabId}
          surface={surface}
        />
      ))}
    </div>
  );
}
