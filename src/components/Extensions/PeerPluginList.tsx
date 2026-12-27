import { useEffect, useState } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { readPluginSnapshot } from "../../lib/pluginSnapshotRequest";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import type { InstalledPlugin } from "./types";
import { t } from "../../i18n";

type Load = { peerId: string; plugins: InstalledPlugin[] | null; error: string | null };

/** Read-only view of the plugins installed on a remote machine. */
export function PeerPluginList({
  peerId,
  peerName,
  query,
  refreshNonce,
  exportingId,
  onExport,
  visible = true,
}: {
  peerId: string;
  peerName: string;
  query: string;
  refreshNonce: number;
  exportingId: string | null;
  onExport: (pluginId: string) => void;
  visible?: boolean;
}) {
  const [load, setLoad] = useState<Load>({ peerId, plugins: null, error: null });
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    setLoad((prev) => ({ peerId, plugins: prev.peerId === peerId ? prev.plugins : null, error: null }));
    void (async () => {
      try {
        const snapshot = await readPluginSnapshot(daemonTransportForPeer(peerId), {
          peerId: () => peerId,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setLoad({ peerId, plugins: snapshot.plugins ?? [], error: null });
      } catch (error) {
        if (!controller.signal.aborted) setLoad((prev) => ({ ...prev, error: String(error) }));
      }
    })();
    return () => controller.abort();
  }, [peerId, refreshNonce, retry, visible]);

  const plugins = load.peerId === peerId ? load.plugins : null;
  const needle = query.trim().toLowerCase();
  const rows = (plugins ?? []).filter((plugin) =>
    `${plugin.id} ${plugin.display_name ?? ""}`.toLowerCase().includes(needle),
  );

  return (
    <div data-testid="peer-plugin-list">
      <div className="store-empty-copy" data-testid="peer-plugins-readonly">
        {t("Plugins on {peer} (read-only). Update, remove and configure them on that machine.", { peer: peerName })}
      </div>
      {load.error && (
        <InlineErrorNotice
          error={load.error}
          operation="loading plugins from {peerName}" operationParams={{ peerName }}
          role="alert"
          actions={[{ label: t("Retry"), onClick: () => setRetry((n) => n + 1) }]}
        />
      )}
      {!plugins && !load.error && <div className="store-empty-copy">Loading plugins…</div>}
      {plugins && rows.length === 0 && <div className="store-empty-copy">No plugins found.</div>}
      <ul>
        {rows.map((plugin) => (
          <li key={plugin.id} className="flex items-center gap-3 py-1.5" data-testid="peer-plugin-row" data-plugin-id={plugin.id}>
            <span className="flex-1 truncate">{plugin.display_name || plugin.id}</span>
            <span>{plugin.version ? `v${plugin.version}` : "—"}</span>
            <span>{plugin.state ?? t("unknown")}</span>
            <button type="button" className="store-btn-sec" disabled={exportingId !== null} onClick={() => onExport(plugin.id)}>
              Export
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
