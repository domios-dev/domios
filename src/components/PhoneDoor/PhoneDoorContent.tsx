import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";
import appleBadgeUrl from "../../assets/badges/apple-black.svg";
import googleBadgeUrl from "../../assets/badges/google.png";
import { invoke } from "../../lib/bridge";
import { askGeneralAgent, generalAgentTab } from "../../lib/generalAgent";
import { nativeBridge } from "../../lib/nativeBridge";
import type { ServeStatus } from "../../lib/webAccess";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { NetworkInfo } from "../MeshPanel/webUiTarget";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { Skeleton, SkeletonBlock } from "../shared/Skeleton";
import { t } from "../../i18n";
import {
  DEFAULT_STORE_LINKS,
  PHONE_DOOR_TILE_SIZE,
  derivePhoneDoorState,
  normalizePairingAddress,
  tailscaleHelpPrompt,
  type PhoneDoorNeedKind,
  type StoreLinks,
} from "./phoneDoorModel";
import {
  acquirePhoneDoor,
  releasePhoneDoor,
  renewPhoneDoorCode,
  usePhoneDoorSnapshot,
} from "./phoneDoorStore";
import { PhoneQrSvg } from "./PhoneQrSvg";
import "./phoneDoor.css";

const CONNECTED_DISPLAY_MS = 2_000;

export interface PhoneDoorContentProps {
  meshEnabled: boolean;
  loading: boolean;
  network: NetworkInfo | null;
  serve: ServeStatus | null;
  apiPort: number;
  machineName?: string;
  active?: boolean;
  mode: "popover" | "mesh";
  stores?: StoreLinks;
  onTurnOnMesh?: () => Promise<void>;
  onAskedGeneral?: () => void;
  onConnectedComplete?: () => void;
}

function collectFallbackAddresses(
  network: NetworkInfo | null,
  serve: ServeStatus | null,
  apiPort: number,
): string[] {
  const candidates: string[] = [];
  const snap = serve?.snapshot;
  if (snap?.state === "ready" && snap.health.ok && snap.url) {
    const normalized = normalizePairingAddress(snap.url);
    if (normalized) candidates.push(normalized);
  }
  if (candidates.length === 0 && network?.tailscale_https_url) {
    const normalized = normalizePairingAddress(network.tailscale_https_url);
    if (normalized) candidates.push(normalized);
  }
  if (candidates.length === 0 && network?.web_listener) {
    const normalized = normalizePairingAddress(`http://${network.web_listener}/`);
    if (normalized) candidates.push(normalized);
  }
  if (candidates.length === 0 && network?.tailscale_ip) {
    const port = network.api_port ?? apiPort;
    const host = network.tailscale_ip.includes(":")
      ? `[${network.tailscale_ip}]`
      : network.tailscale_ip;
    const normalized = normalizePairingAddress(`http://${host}:${port}/`);
    if (normalized) candidates.push(normalized);
  }
  return candidates;
}

function StoreRow({ stores }: { stores: StoreLinks }) {
  const openStore = (url: string) => {
    void nativeBridge.openUrl(url);
  };
  return (
    <div className="ct-phone-door__stores" data-testid="phone-door-stores">
      {stores.iosUrl ? (
        <a
          href={stores.iosUrl}
          className="ct-phone-door__badge-link"
          aria-label={t("Download on the App Store")}
          onClick={(event) => {
            event.preventDefault();
            openStore(stores.iosUrl!);
          }}
        >
          <img
            className="ct-phone-door__badge-apple"
            src={appleBadgeUrl}
            alt={t("Download on the App Store")}
          />
        </a>
      ) : (
        <div className="ct-phone-door__soon">
          <span>iPhone</span>
          <span className="ct-phone-door__soon-muted">{t("soon")}</span>
        </div>
      )}
      {stores.androidUrl ? (
        <a
          href={stores.androidUrl}
          className="ct-phone-door__badge-google-wrap"
          aria-label={t("Get it on Google Play")}
          onClick={(event) => {
            event.preventDefault();
            openStore(stores.androidUrl!);
          }}
        >
          <img
            className="ct-phone-door__badge-google"
            src={googleBadgeUrl}
            alt={t("Get it on Google Play")}
          />
        </a>
      ) : (
        <div className="ct-phone-door__soon">
          <span>Android</span>
          <span className="ct-phone-door__soon-muted">{t("soon")}</span>
        </div>
      )}
    </div>
  );
}

function LoadingDoor({ stores }: { stores: StoreLinks }) {
  return (
    <div className="ct-phone-door" data-testid="phone-door-loading">
      <span role="status" className="sr-only">
        {t("Preparing phone code")}
      </span>
      <Skeleton className="flex flex-col items-center">
        <div className="mt-[5px]">
          <SkeletonBlock shape="tile" width={PHONE_DOOR_TILE_SIZE} height={PHONE_DOOR_TILE_SIZE} />
        </div>
        <div className="my-[13px]">
          <SkeletonBlock width={176} height={16} />
        </div>
        <StoreRow stores={stores} />
      </Skeleton>
    </div>
  );
}

export function PhoneDoorContent({
  meshEnabled,
  loading,
  network,
  serve,
  apiPort,
  machineName,
  active = true,
  mode,
  stores = DEFAULT_STORE_LINKS,
  onTurnOnMesh,
  onAskedGeneral,
  onConnectedComplete,
}: PhoneDoorContentProps) {
  const muxStore = useContext(MuxStateStoreContext);
  const doorTokenRef = useRef<symbol | null>(null);
  if (doorTokenRef.current === null) {
    doorTokenRef.current = Symbol("phone-door");
  }

  const state = derivePhoneDoorState({ meshEnabled, loading, network, serve });
  const snapshot = usePhoneDoorSnapshot();
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  const fallbackAddresses = useMemo(
    () => collectFallbackAddresses(network, serve, apiPort),
    [network, serve, apiPort],
  );
  const fallbackRef = useRef({ addresses: fallbackAddresses, machineName });
  fallbackRef.current = { addresses: fallbackAddresses, machineName };

  const shouldAcquire = active && state.kind === "ready";
  useEffect(() => {
    const token = doorTokenRef.current!;
    if (!shouldAcquire) {
      releasePhoneDoor(token);
      return;
    }
    acquirePhoneDoor(token, fallbackRef.current.addresses, fallbackRef.current.machineName);
    return () => {
      releasePhoneDoor(token);
    };
  }, [shouldAcquire]);

  const connectedAtMs = snapshot.connected?.atMs ?? null;
  useEffect(() => {
    if (!active || connectedAtMs === null) return;
    const timer = setTimeout(() => {
      if (mode === "popover") {
        onConnectedComplete?.();
      } else {
        renewPhoneDoorCode(fallbackRef.current.addresses, fallbackRef.current.machineName);
      }
    }, CONNECTED_DISPLAY_MS);
    return () => clearTimeout(timer);
  }, [active, connectedAtMs, mode, onConnectedComplete]);

  const generalName = useMemo(() => {
    const mux = muxStore?.getState();
    if (!mux) return t("General");
    const found = generalAgentTab(mux);
    if (!found) return t("General");
    return mux.tabs[found.tabId]?.title?.trim() || t("General");
  }, [muxStore]);

  const handleTurnOnMesh = async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      if (onTurnOnMesh) {
        await onTurnOnMesh();
      } else {
        await invoke("mesh_set_enabled", { enabled: true });
      }
    } catch (cause) {
      setActionError(cause);
    } finally {
      setActionBusy(false);
    }
  };

  const handleAskGeneral = async (kind: PhoneDoorNeedKind) => {
    setActionBusy(true);
    setActionError(null);
    try {
      const mux = muxStore?.getState();
      if (!mux) {
        throw new Error(t("The General Agent is not running. Open General and try again."));
      }
      await askGeneralAgent(mux, tailscaleHelpPrompt(kind, network?.api_port ?? apiPort));
      onAskedGeneral?.();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setActionBusy(false);
    }
  };

  if (snapshot.connected) {
    return (
      <div className="ct-phone-door" data-testid="phone-door-connected">
        <div className="ct-phone-door__done" role="status">
          <div className="ct-phone-door__done-ring" aria-hidden="true">
            <Check size={30} strokeWidth={2.2} />
          </div>
          <strong className="ct-phone-door__done-label">
            {t("{phone} is connected", { phone: snapshot.connected.deviceName })}
          </strong>
        </div>
      </div>
    );
  }

  if (state.kind === "mesh_off") {
    return (
      <div className="ct-phone-door" data-testid="phone-door-need" data-phone-door-state="mesh_off">
        <div className="ct-phone-door__need">
          <p className="ct-phone-door__need-text">{t("Mesh is off, so a phone can't connect.")}</p>
          <button
            type="button"
            className="ct-phone-door__btn"
            disabled={actionBusy}
            onClick={() => void handleTurnOnMesh()}
          >
            {t("Turn on Mesh")}
          </button>
          {actionError != null && (
            <InlineErrorNotice error={actionError} operation={t("turning on Mesh")} compact role="alert" />
          )}
        </div>
      </div>
    );
  }

  if (
    state.kind === "tailscale_not_installed" ||
    state.kind === "tailscale_not_running" ||
    state.kind === "tailscale_signed_out" ||
    state.kind === "tailscale_connecting"
  ) {
    const sentence: Record<PhoneDoorNeedKind, string> = {
      tailscale_not_installed: t(
        "The phone connects through Tailscale. It isn't installed on this computer.",
      ),
      tailscale_not_running: t("Tailscale isn't running on this computer."),
      tailscale_signed_out: t("Tailscale isn't signed in on this computer."),
      tailscale_connecting: t("Tailscale is still connecting. The code will appear here."),
    };
    const quiet = state.kind === "tailscale_connecting";
    return (
      <div className="ct-phone-door" data-testid="phone-door-need" data-phone-door-state={state.kind}>
        <div className="ct-phone-door__need">
          <p className="ct-phone-door__need-text">{sentence[state.kind]}</p>
          <button
            type="button"
            className={`ct-phone-door__btn${quiet ? " ct-phone-door__btn--quiet" : ""}`}
            disabled={actionBusy}
            onClick={() => void handleAskGeneral(state.kind)}
          >
            {t("Ask {name} to help", { name: generalName })}
          </button>
          {actionError != null && (
            <InlineErrorNotice error={actionError} operation={t("asking General for help")} compact role="alert" />
          )}
        </div>
      </div>
    );
  }

  if (state.kind === "loading" || snapshot.status === "loading" || snapshot.status === "idle") {
    return <LoadingDoor stores={stores} />;
  }

  const hasAnyStore = Boolean(stores.iosUrl || stores.androidUrl);
  const expired = snapshot.status === "expired";
  const failed = snapshot.status === "error";
  const caption = expired
    ? t("This code has expired")
    : failed
      ? t("Couldn't make a code")
      : hasAnyStore
        ? t("Get the app and scan")
        : t("Scan with the Domios app");
  const renewLabel = failed ? t("Try again") : t("Show a new code");

  return (
    <div
      className="ct-phone-door"
      data-testid="phone-door-ready"
      data-phone-door-state={expired ? "expired" : failed ? "error" : "ready"}
    >
      <PhoneQrSvg
        value={snapshot.active?.url ?? null}
        dead={expired || failed}
        actionLabel={expired || failed ? renewLabel : undefined}
        onAction={() => renewPhoneDoorCode(fallbackAddresses, machineName)}
      />
      <p className="ct-phone-door__line">{caption}</p>
      <StoreRow stores={stores} />
    </div>
  );
}
