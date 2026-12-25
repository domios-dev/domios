import { useRef, useState } from "react";
import { Copy, Ellipsis, ExternalLink, RefreshCw, ShieldCheck } from "lucide-react";
import type { AppConfig } from "../../lib/types";
import type { ServeStatus } from "../../lib/webAccess";
import { useMeshMachineIdentity } from "../../lib/useMeshMachineIdentities";
import { deriveWebUiView } from "../MeshPanel/meshWebUi";
import {
  buildWebUiTarget,
  canShareWebUiRoute,
  classifyWebUiRoute,
  webUiListenerReady,
  type NetworkInfo,
} from "../MeshPanel/webUiTarget";
import type { WebUiAction } from "../MeshPanel/WebAccessPanel";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { MachineGlyph } from "../shared/MachineGlyph";
import { t } from "../../i18n";
import { PairedPhonesList } from "./PairedPhonesList";
import { PhoneDoorContent } from "./PhoneDoorContent";

export interface MeshPhoneCardProps {
  config: AppConfig;
  machineName: string;
  network: NetworkInfo | null;
  serve: ServeStatus | null;
  loading: boolean;
  touch?: boolean;
  active?: boolean;
  onOpenBrowser: (link: string) => void;
  onCopyLink: (link: string) => Promise<void>;
  onWebUiAction: (action: WebUiAction) => Promise<string | void>;
  onTurnOnMesh: () => Promise<void>;
  onAskedGeneral?: () => void;
}

export function MeshPhoneCard({
  config,
  machineName,
  network,
  serve,
  loading,
  touch = false,
  active = true,
  onOpenBrowser,
  onCopyLink,
  onWebUiAction,
  onTurnOnMesh,
  onAskedGeneral,
}: MeshPhoneCardProps) {
  const identity = useMeshMachineIdentity(null, true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [menuError, setMenuError] = useState<unknown>(null);
  const [menuBusy, setMenuBusy] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);

  const meshEnabled = config.mesh.enabled;
  const ready = webUiListenerReady(network, serve);
  const target = buildWebUiTarget(config, network, serve);
  const route = classifyWebUiRoute(config, network, serve);
  const shareable = canShareWebUiRoute(route.kind, ready);
  const view = deriveWebUiView(serve?.snapshot, loading);
  const hasMenu = meshEnabled && (ready || view.canSetup || view.canRepair);

  async function runMenuAction(operation: () => Promise<string | void>) {
    setMenuBusy(true);
    setNotice(null);
    setMenuError(null);
    try {
      const result = await operation();
      if (result) setNotice(result);
    } catch (cause) {
      setMenuError(cause);
    } finally {
      setMenuBusy(false);
      setMenuOpen(false);
    }
  }

  return (
    <div
      role="region"
      aria-label={t("Connect a phone")}
      data-testid="mesh-phone-card"
      className="ct-card ct-phone-door__card"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="ct-phone-door__head">
        <MachineGlyph {...identity} size="mark-15" muted />
        <span className="ct-phone-door__head-name">{machineName}</span>
        {hasMenu && (
          <>
            <button
              ref={moreRef}
              type="button"
              className="ct-phone-door__more"
              title={t("More")}
              aria-label={t("Browser access options")}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              onClick={() => setMenuOpen((current) => !current)}
            >
              <Ellipsis size={15} aria-hidden="true" />
            </button>
            <AnchoredPopover
              open={menuOpen}
              anchor={moreRef}
              placement="bottom-end"
              gap={4}
              width={216}
              onClose={() => setMenuOpen(false)}
            >
              <div
                role="menu"
                aria-label={t("Browser access options")}
                className="ct-portal-menu ct-menu box-border w-full !p-[5px]"
              >
                {ready && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={menuBusy}
                    className="ct-menu-row"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenBrowser(target.link);
                    }}
                  >
                    <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>{t("Open in browser")}</span>
                  </button>
                )}
                {ready && shareable && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={menuBusy}
                    className="ct-menu-row"
                    onClick={() =>
                      void runMenuAction(async () => {
                        await onCopyLink(target.link);
                        return t("Link copied.");
                      })
                    }
                  >
                    <Copy size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>{t("Copy link")}</span>
                  </button>
                )}
                {view.canSetup && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={menuBusy}
                    className="ct-menu-row"
                    onClick={() => void runMenuAction(() => onWebUiAction("setup"))}
                  >
                    <ShieldCheck size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>
                      {view.operatorBootstrap
                        ? t("Set up Tailscale operator")
                        : t("Enable HTTPS (Tailscale Serve)")}
                    </span>
                  </button>
                )}
                {view.canRepair && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={menuBusy}
                    className="ct-menu-row"
                    onClick={() => void runMenuAction(() => onWebUiAction("repair"))}
                  >
                    <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
                    <span>{t("Repair route")}</span>
                  </button>
                )}
              </div>
            </AnchoredPopover>
          </>
        )}
      </div>

      <PhoneDoorContent
        active={active}
        mode="mesh"
        meshEnabled={meshEnabled}
        loading={loading}
        network={network}
        serve={serve}
        apiPort={config.api.port}
        machineName={machineName}
        onTurnOnMesh={onTurnOnMesh}
        onAskedGeneral={onAskedGeneral}
      />

      {notice && (
        <p role="status" className="px-3 pb-2 text-center text-[11.5px] text-[var(--ct-muted-fg)]">
          {notice}
        </p>
      )}
      {menuError != null && (
        <div className="px-2 pb-2">
          <InlineErrorNotice error={menuError} operation={t("setting up web access")} compact role="alert" />
        </div>
      )}

      <PairedPhonesList active={active} touch={touch} />
    </div>
  );
}
