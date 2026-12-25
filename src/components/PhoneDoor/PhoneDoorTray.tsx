import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { QrCode } from "lucide-react";
import { invoke, listen } from "../../lib/bridge";
import type { AppConfig } from "../../lib/types";
import type { ServeStatus } from "../../lib/webAccess";
import type { NetworkInfo } from "../MeshPanel/webUiTarget";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { UI_TRAY_BTN } from "../shared/design";
import { t } from "../../i18n";
import { PhoneDoorContent } from "./PhoneDoorContent";
import { PHONE_DOOR_WIDTH } from "./phoneDoorModel";

interface PhoneDoorPopoverProps {
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  meshEnabledProp?: boolean;
  apiPort?: number;
  onClose: () => void;
}

export function PhoneDoorPopover({
  open,
  anchor,
  meshEnabledProp,
  apiPort = 7685,
  onClose,
}: PhoneDoorPopoverProps) {
  const [network, setNetwork] = useState<NetworkInfo | null>(null);
  const [serve, setServe] = useState<ServeStatus | null>(null);
  const [meshEnabled, setMeshEnabled] = useState(meshEnabledProp ?? true);
  const [effectivePort, setEffectivePort] = useState(apiPort);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (meshEnabledProp !== undefined) setMeshEnabled(meshEnabledProp);
  }, [meshEnabledProp]);

  const load = useCallback(async (accept: () => boolean = () => true) => {
    const [status, net, cfg] = await Promise.all([
      invoke<ServeStatus>("get_serve_status").catch(() => null),
      invoke<NetworkInfo>("get_network_info").catch(() => null),
      meshEnabledProp === undefined ? invoke<AppConfig>("get_config").catch(() => null) : Promise.resolve(null),
    ]);
    if (!accept()) return;
    setServe(status);
    setNetwork(net);
    if (cfg) {
      setMeshEnabled(cfg.mesh.enabled);
      setEffectivePort(cfg.api.port);
    } else if (net?.api_port) {
      setEffectivePort(net.api_port);
    }
    setLoading(false);
  }, [meshEnabledProp]);

  useEffect(() => {
    if (!open) {
      setLoading(true);
      return;
    }
    let alive = true;
    const refresh = () => {
      void load(() => alive);
    };
    refresh();
    let stop: (() => void) | undefined;
    void listen("mesh-state-changed", refresh).then((unlisten) => {
      if (alive) stop = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, [open, load]);

  const turnOnMesh = useCallback(async () => {
    await invoke("mesh_set_enabled", { enabled: true });
    setMeshEnabled(true);
    await load();
  }, [load]);

  return (
    <AnchoredPopover
      open={open}
      anchor={anchor}
      placement="bottom-center"
      gap={4}
      width={PHONE_DOOR_WIDTH}
      onClose={onClose}
    >
      <div
        data-testid="phone-door-popover"
        className="ct-portal-menu ct-menu box-border w-full !p-[5px]"
      >
        <PhoneDoorContent
          active={open}
          mode="popover"
          meshEnabled={meshEnabled}
          loading={loading}
          network={network}
          serve={serve}
          apiPort={effectivePort}
          onTurnOnMesh={turnOnMesh}
          onAskedGeneral={onClose}
          onConnectedComplete={onClose}
        />
      </div>
    </AnchoredPopover>
  );
}

interface PhoneDoorTrayProps {
  locked?: boolean;
  meshEnabled?: boolean;
  apiPort?: number;
}

export function PhoneDoorTray({ locked = false, meshEnabled, apiPort }: PhoneDoorTrayProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (locked && open) setOpen(false);
  }, [locked, open]);

  if (locked) return null;

  const label = t("Connect a phone");
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="phone-door-tray"
        onClick={() => setOpen((current) => !current)}
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={
          open
            ? "ct-liquid-interactive flex items-center justify-center w-7 h-7 min-h-[44px] sm:min-h-0 rounded-md text-[var(--ct-accent)] bg-[var(--ct-hover)]"
            : UI_TRAY_BTN
        }
      >
        <QrCode size={14} aria-hidden="true" />
      </button>

      <PhoneDoorPopover
        open={open}
        anchor={triggerRef}
        meshEnabledProp={meshEnabled}
        apiPort={apiPort}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
