/**
 * Tab status pills contributed by `statusBubble` plugins (e.g. Git), rendered
 * inline in the tab top bar. Each pill sizes to `--ct-tab-pill-h` so it shares
 * the bar's height rhythm with the mode switch and usage pill.
 *
 * A pill with an `action` (e.g. Git → `openPanel:git`) opens that host view on
 * click; without one, it opens the plugin's glance popover.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlancePopover } from "./GlancePopover";
import { SELECT_EXTENSION_EVENT } from "../Titlebar/extensionsTrayLogic";
import type { Tone } from "./ViewNodeRenderer";
import { ensurePluginSnapshot, usePluginSnapshotStore } from "../../lib/pluginSnapshotStore";
import { subscribePluginBubble, type BubbleData, type PluginBubbleSubscription } from "../../lib/pluginBubbleCache";
import { supportsPluginBubble } from "../../lib/pluginBubbleModel";
import { watchRepository, type RepoWatchState } from "../../lib/repoWatch";

import { usePluginTabMenu } from "../../lib/pluginTabMenu";
import { t } from "../../i18n";

interface BubblePlugin {
  id: string;
  display_name?: string | null;
  config_help?: string | null;
  recordingTrigger: boolean;
}
interface SnapPlugin {
  id: string;
  display_name?: string | null;
  config_help?: string | null;
  capabilities?: { status_bubble?: boolean; local_recording_trigger?: boolean } | null;
}

const TONE: Record<Tone, string> = {
  default: "var(--ct-fg)",
  muted: "var(--ct-muted)",
  ok: "var(--ct-ok)",
  warn: "var(--ct-warn)",
  danger: "var(--ct-err)",
  accent: "var(--ct-accent, #5b8cff)",
};

function openPanel(action: string, cwd: string | null) {
  if (action.startsWith("openPanel:")) {
    window.dispatchEvent(
      new CustomEvent("codeterm:open-panel", { detail: { panel: action.slice("openPanel:".length), cwd } }),
    );
  } else if (action === "settings") {
    window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "extensions" } }));
  }
}

export function PluginBubbles({
  cwd,
  tabId,
  isActive,
}: {
  cwd: string | null;
  tabId: string;
  /** Only a visible tab computes its own bubbles; a hidden one rides along
   * on whatever its shared (plugin, repo) cache entry already has. */
  isActive: boolean;
}) {
  const snapshotState = usePluginSnapshotStore();
  const receiverMenu = usePluginTabMenu();
  const [pills, setPills] = useState<Record<string, BubbleData | null>>({});
  const [open, setOpen] = useState<{ id: string; name: string; configHelp?: string } | null>(null);
  const glanceAnchor = useRef<HTMLElement | null>(null);
  const [watch, setWatch] = useState<RepoWatchState | null>(null);
  const glanceContext = useMemo(() => ({ cwd, tabId }), [cwd, tabId]);
  const plugins = useMemo(
    () =>
      (snapshotState.snapshot.plugins as SnapPlugin[])
        .filter(supportsPluginBubble)
        .map((p) => ({
          id: p.id, display_name: p.display_name, config_help: p.config_help,
          recordingTrigger: p.capabilities?.local_recording_trigger === true,
        })),
    [snapshotState.snapshot.plugins],
  );

  useEffect(() => {
    if (!isActive) return;
    const controller = new AbortController();
    void ensurePluginSnapshot({ background: true, signal: controller.signal }).catch(() => {});
    return () => controller.abort();
  }, [isActive]);

  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const subscriptionsRef = useRef<PluginBubbleSubscription[]>([]);

  // Subscribed once per (plugin, cwd, tab) identity — isActive changes go
  // through setActive below, never through re-subscribing.
  useEffect(() => {
    const subs = plugins.map((p) =>
      subscribePluginBubble(p.id, p.recordingTrigger ? null : cwd, tabId, isActiveRef.current, (value) => {
        setPills((prev) => (prev[p.id] === value ? prev : { ...prev, [p.id]: value }));
      }),
    );
    subscriptionsRef.current = subs;
    return () => {
      for (const sub of subs) sub.unsubscribe();
      subscriptionsRef.current = [];
    };
  }, [plugins, cwd, tabId]);

  useEffect(() => {
    for (const sub of subscriptionsRef.current) sub.setActive(isActive);
  }, [isActive]);

  // Keep cached repository state invalidated while its tabs remain mounted.
  useEffect(() => {
    if (!cwd) {
      setWatch(null);
      return;
    }
    const lease = watchRepository(cwd, setWatch);
    return () => {
      lease.release();
      setWatch(null);
    };
  }, [cwd]);

  const visible = plugins.filter((p) => pills[p.id] && !p.recordingTrigger && receiverMenu.receiverTargets[p.id] !== tabId);
  const watchReason = watch?.status === "unavailable" ? watch.reason : null;
  // Only a proven watch reads as live; pending and unwatched say so.
  const watchState = watchReason ? "unavailable" : (watch?.status ?? "idle");

  const onClick = useCallback((p: BubblePlugin, e: React.MouseEvent<HTMLElement>) => {
    const pill = pills[p.id];
    if (pill?.action) {
      openPanel(pill.action, cwd);
      return;
    }
    glanceAnchor.current = e.currentTarget;
    setOpen({
      id: p.id,
      name: p.display_name || p.id,
      configHelp: p.config_help ?? undefined,
    });
  }, [pills, cwd]);

  if (visible.length === 0 && !open) return null;

  return (
    <>
      {visible.map((p) => {
        const b = pills[p.id] as BubbleData;
        const base = b.tooltip || p.display_name || p.id;
        const c = TONE[b.tone ?? "default"];
        const tooltip = watchReason
          ? t("{base} — repository watch unavailable ({watchReason})", { base, watchReason })
          : watchState === "watching"
            ? base
            : t("{base} — repository watch {watchState}", { base, watchState });
        return (
          <button
            key={p.id}
            data-testid={`plugin-bubble-${p.id}`}
            data-watch-state={watchState === "watching" ? "live" : watchState}
            onClick={(e) => onClick(p, e)}
            onMouseDown={(e) => e.preventDefault()}
            title={tooltip}
            className="ct-bar-pill ct-bar-pill--tinted"
            style={{ "--ct-bar-pill-tone": c } as React.CSSProperties}
          >
            {b.label}
          </button>
        );
      })}
      {open && (
        <GlancePopover
          key={open.id}
          pluginId={open.id}
          displayName={open.name}
          configHelp={open.configHelp}
          anchor={glanceAnchor}
          ctx={glanceContext}
          onClose={() => setOpen(null)}
          onOpenSettings={(id) => {
            window.dispatchEvent(new CustomEvent(SELECT_EXTENSION_EVENT, { detail: { id } }));
            window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: "extensions" } }));
          }}
        />
      )}
    </>
  );
}
