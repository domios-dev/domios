import type { ServeReconcileSnapshot } from "../../lib/webAccess";
import { t } from "../../i18n";

export type WebUiTone = "ready" | "warn" | "conflict" | "error" | "neutral";

export interface WebUiView {
  state: string;
  label: string;
  tone: WebUiTone;
  url: string | null;
  canSetup: boolean;
  canRepair: boolean;
  canCopyUrl: boolean;
  canDisable: boolean;
  operatorBootstrap: boolean;
  bootstrapCommand: string | null;
  detail: string | null;
}

function ownsRoute(snap: ServeReconcileSnapshot): boolean {
  if (snap.route?.ownership === "owned") return true;
  return (snap.routes ?? []).some((r) => r.ownership === "owned");
}

function readyDetail(snap: ServeReconcileSnapshot): string | null {
  if (snap.binary.version_skew) {
    const { cli_version, daemon_version } = snap.binary;
    return `Tailscale CLI/daemon version skew (${cli_version ?? "?"} vs ${daemon_version ?? "?"}).`;
  }
  if (snap.health.build_matches === false) {
    const served = snap.health.daemon_build ?? "unknown";
    const expected = snap.health.expected_build ?? "this build";
    return `Serving a different build (${served}) than ${expected}.`;
  }
  return null;
}

export function deriveWebUiView(
  snapshot: ServeReconcileSnapshot | null | undefined,
  loading: boolean,
): WebUiView {
  if (!snapshot) {
    return {
      state: loading ? "loading" : "unknown",
      label: loading ? t("Checking…") : t("Unavailable"),
      tone: "neutral",
      url: null,
      canSetup: false,
      canRepair: false,
      canCopyUrl: false,
      canDisable: false,
      operatorBootstrap: false,
      bootstrapCommand: null,
      detail: loading ? null : t("Web access status is unavailable."),
    };
  }

  const url = snapshot.url ?? null;
  const owned = ownsRoute(snapshot);
  const base = {
    state: snapshot.state,
    url,
    canCopyUrl: Boolean(url),
    canDisable: owned,
    operatorBootstrap: snapshot.operator_bootstrap_required,
    bootstrapCommand: snapshot.bootstrap_command ?? null,
  };

  switch (snapshot.state) {
    case "ready":
      return {
        ...base,
        label: t("Ready"),
        tone: "ready",
        canSetup: false,
        canRepair: false,
        detail: readyDetail(snapshot),
      };
    case "operator_bootstrap_required":
      return {
        ...base,
        label: t("Setup required"),
        tone: "warn",
        canSetup: true,
        canRepair: false,
        detail: snapshot.bootstrap_command
          ? t("Operator bootstrap needed: {command}", { command: snapshot.bootstrap_command })
          : t("Operator bootstrap needed before Serve can bind the HTTPS port."),
      };
    case "setup_required":
      return {
        ...base,
        label: t("Setup required"),
        tone: "warn",
        canSetup: true,
        canRepair: false,
        detail: snapshot.binary.installed
          ? t("Tailscale Serve isn't configured for this daemon yet.")
          : t("Install Tailscale to publish a clean HTTPS link."),
      };
    case "conflict":
      return {
        ...base,
        label: t("Conflict"),
        tone: "conflict",
        canSetup: false,
        canRepair: true,
        detail:
          snapshot.conflict ??
          t("Another Serve route already occupies the HTTPS port."),
      };
    case "unhealthy":
      return {
        ...base,
        label: t("Unhealthy"),
        tone: "error",
        canSetup: false,
        canRepair: true,
        detail:
          snapshot.health.error ??
          (snapshot.health.status
            ? t("Web UI health check returned {status}.", { status: snapshot.health.status })
            : t("The published URL is not responding.")),
      };
    default:
      return {
        ...base,
        label: t("Unavailable"),
        tone: "neutral",
        canSetup: false,
        canRepair: true,
        detail: t("Unrecognized web access state."),
      };
  }
}
