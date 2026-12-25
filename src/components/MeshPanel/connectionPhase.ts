import { t } from "../../i18n";
export type ConnectionPhase = import("../../../gen/ConnectionPhase").ConnectionPhase;
export type PeerConnection = import("../../../gen/PeerConnection").PeerConnection;

export function connectionPresentation(phase?: ConnectionPhase): { connecting: boolean; label: string } {
  switch (phase) {
    case "discovering": return { connecting: true, label: t("Connecting — locating machine") };
    case "connecting": return { connecting: true, label: t("Connecting — opening transport") };
    case "verifying": return { connecting: true, label: t("Connecting — verifying identity") };
    case "committing": return { connecting: true, label: t("Connecting — completing handshake") };
    case "auth_refused": return { connecting: false, label: t("Authentication refused — retry scheduled") };
    case "membership_expired": return { connecting: false, label: t("Membership expired — waiting for renewal") };
    case "peer_needs_update": return { connecting: false, label: t("Peer needs an update") };
    case "ready": return { connecting: false, label: t("Connected") };
    case "failed": return { connecting: false, label: t("Unreachable — connection failed") };
    case "retrying": return { connecting: false, label: t("Unreachable — retry scheduled") };
    default: return { connecting: false, label: t("Waiting for a connection attempt") };
  }
}
