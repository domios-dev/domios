import type {TabContext} from "../../../packages/plugin-sdk/src/tabContext";
import { invokePluginWithConsent, setPluginPermission } from "../../lib/pluginConsent";
/**
 * The plugin "glance" — a Chrome-extension-style popover that renders a
 * plugin's read-only `renderGlance()` ViewNode tree. Not settings: a quick peek
 * (Bitwarden account, transcriber status, …) with a gear to open full settings.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { invoke, IS_WEB, listen } from "../../lib/bridge";
import { classifyTabTarget } from "../../lib/remoteTabTransport";
import { relayTarget } from "../../lib/webApi";
import type { RecordingStatus } from "../../../gen/RecordingStatus";
import { Button } from "../shared/Button";
import { PluginUiHost } from "./PluginUiHost";
import type { PluginUiHostState } from "../../lib/pluginUiHostModel";
import { configureWithAI } from "../../lib/pluginConfigure";
import type { DaemonApiConfig } from "../../lib/webApi";
import { GearIcon } from "../Icons";
import { ensurePluginSnapshot } from "../../lib/pluginSnapshotStore";
import { buildGlanceView, pluginHasGlance } from "./glanceModel";
import { GlanceBody, type GlanceView } from "./ViewNodeRenderer";
import { t } from "../../i18n";

export function GlancePopover({
  pluginId,
  displayName,
  configHelp,
  anchor,
  ctx,
  onClose,
  onOpenSettings,
  hoverOnly = false,
  footer,
}: {
  hoverOnly?: boolean;
  footer?: ReactNode;
  pluginId: string;
  displayName: string;
  /** Opt-in instructions; absent means this plugin is not AI-configurable. */
  configHelp?: string;
  /** The trigger the glance hangs from. */
  anchor: RefObject<HTMLElement | null>;
  ctx?: TabContext;
  onClose: () => void;
  onOpenSettings: (pluginId: string) => void;
}) {
  const [view, setView] = useState<GlanceView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState<RecordingStatus | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const connectPending = useRef(false);
  const generation = useRef(0);
  const snapshotRequest = useRef<AbortController | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const localDesktop = !IS_WEB && classifyTabTarget(ctx?.tabId).kind === "local" && !relayTarget();

  const load = useCallback(
    async (action?: string) => {
      snapshotRequest.current?.abort();
      const controller = new AbortController();
      snapshotRequest.current = controller;
      const ownGeneration = ++generation.current;
      setView(null);
      setError(null);
      try {
        const snapshot = await ensurePluginSnapshot({ signal: controller.signal });
        const plugin = snapshot.plugins.find((item) => item.id === pluginId);
        const recordingStatus = localDesktop && plugin?.capabilities?.local_recording_trigger === true
          && plugin.sensitive_permissions?.some(({ key }) => key === "local_recording")
          ? invoke<RecordingStatus>("local_recording_status", { pluginId }).catch(() => null)
          : null;
        const v = pluginHasGlance(snapshot.plugins, pluginId)
          ? await invokePluginWithConsent<GlanceView | null>("plugin_glance", { pluginId, action, ctx: ctx ?? {} }, () => ownGeneration === generation.current)
          : null;
        const status = await recordingStatus;
        if (generation.current !== ownGeneration) return;
        setRecording(status);
        setView(buildGlanceView(v, configHelp));
        setError(null);
      } catch (e) {
        if (generation.current !== ownGeneration) return;
        setError(String(e));
      }
    },
    [pluginId, ctx, configHelp, localDesktop],
  );

  useEffect(() => {
    void load();
    return () => { generation.current++; snapshotRequest.current?.abort(); };
  }, [load]);

  useEffect(() => {
    if (!localDesktop || recording?.pluginId !== pluginId) return;
    let active = true;
    const statusSub = listen<RecordingStatus>("local-recording-status", ({ payload }) => {
      if (active && payload?.pluginId === pluginId && (!connectPending.current || payload.available)) void load();
    });
    const invalidateKind = `status_bubble:invalidate:${pluginId}`;
    const contributionSub = listen<{ kind: string }>("contributions-changed", ({ payload }) => {
      if (active && payload?.kind === invalidateKind && !connectPending.current) void load();
    });
    void statusSub.catch(() => {});
    void contributionSub.catch(() => {});
    return () => {
      active = false;
      void statusSub.then((unlisten) => unlisten(), () => {});
      void contributionSub.then((unlisten) => unlisten(), () => {});
    };
  }, [localDesktop, load, pluginId, recording?.pluginId]);

  async function connectRecording() {
    if (!localDesktop || relayTarget() || recording?.pluginId !== pluginId || connectPending.current) return;
    connectPending.current = true;
    setConnecting(true);
    setConnectError(null);
    try {
      if (!recording.granted) {
        await setPluginPermission(pluginId, "local_recording", true);
        setRecording({ ...recording, granted: true });
      }
      await invoke("local_recording_set_enabled", { pluginId, enabled: true });
      await load();
    } catch (failure) {
      setConnectError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      connectPending.current = false;
      setConnecting(false);
    }
  }

  // Dismiss on outside click + Escape.
  useEffect(() => {
    const trigger = anchor.current;
    const onDown = (e: MouseEvent) => {
      if (document.querySelector("[data-plugin-consent]")) return;
      if (menuRef.current && !menuRef.current.contains(e.target as Node) && !trigger?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { onClose(); trigger?.focus(); }
    };
    const onMove = (e: PointerEvent) => {
      if (document.querySelector("[data-plugin-consent]")) return;
      if (!hoverOnly || !trigger || !menuRef.current) return;
      const a = trigger.getBoundingClientRect();
      const b = menuRef.current.getBoundingClientRect();
      const inside = e.clientX >= Math.min(a.left, b.left) && e.clientX <= Math.max(a.right, b.right) && e.clientY >= Math.min(a.top, b.top) && e.clientY <= Math.max(a.bottom, b.bottom);
      if (!inside) onClose();
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, anchor, hoverOnly]);

  const onAction = useCallback(
    (action: string) => {
      if (action === "settings") {
        onOpenSettings(pluginId);
        onClose();
        return;
      }
      if (action.startsWith("openPanel:")) {
        const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : null;
        window.dispatchEvent(new CustomEvent("codeterm:open-panel", { detail: { panel: action.slice("openPanel:".length), cwd } }));
        onClose();
        return;
      }
      if (action === "configure-with-ai") {
        if (!configHelp) return;
        void (async () => {
          try {
            const cfg = await invoke<{ api?: DaemonApiConfig }>("get_config").catch(
              () => ({}) as { api?: DaemonApiConfig },
            );
            await configureWithAI(pluginId, displayName, configHelp, cfg.api ?? {});
            onClose();
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
          }
        })();
        return;
      }
      void load(action);
    },
    [pluginId, displayName, configHelp, load, onOpenSettings, onClose, ctx],
  );

  const hostState: PluginUiHostState = error ? { status: "error", reason: error }
    : !view ? { status: "loading" }
    : view.nodes.length ? { status: "ready" }
    : { status: "empty", reason: t("This plugin has no status to show.") };

  return (
    <AnchoredPopover open anchor={anchor} placement="bottom-end" gap={6}>
    <div
      ref={menuRef}
      role="dialog"
      aria-label={t("{name} receiver status", { name: displayName })}
      style={{
        width: 280,
        background: "color-mix(in srgb, var(--ct-bg-elev, #1e1e2e) 92%, transparent)",
        backdropFilter: "blur(24px) saturate(150%)",
        border: "1px solid var(--ct-border-default, rgba(255,255,255,0.12))",
        borderRadius: 12,
        boxShadow: "0 16px 48px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.06)",
        padding: 14,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
        <span style={{ fontSize: 13, fontWeight: 620 }}>{view?.title ?? displayName}</span>
        <button
          onClick={() => { onOpenSettings(pluginId); onClose(); }}
          title="Open settings"
          aria-label="Open settings"
          style={{ background: "transparent", border: "none", color: "var(--ct-muted)", cursor: "pointer", display: "flex", padding: 2 }}
        >
          <GearIcon size={14} />
        </button>
      </div>
      <PluginUiHost pluginId={pluginId} state={hostState} onRetry={() => void load()} height={240}>
        {view && <GlanceBody view={view} onAction={onAction} />}
      </PluginUiHost>
      {localDesktop && view && recording?.pluginId === pluginId && (!recording.granted || !recording.enabled) && (
        <div className="mt-3 flex flex-col items-start gap-2">
          {!recording.granted && <p className="text-xs">{t("Allow {name} to start and stop recording from your selected microphone.", { name: displayName })}</p>}
          <Button size="sm" loading={connecting} onClick={() => void connectRecording()}>
            {recording.granted ? t("Connect") : t("Grant & Connect")}
          </Button>
          {connectError && <p role="alert" className="text-xs">{connectError}</p>}
        </div>
      )}
      {footer}
    </div>
    </AnchoredPopover>
  );
}
