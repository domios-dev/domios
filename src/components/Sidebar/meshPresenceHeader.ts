import { t } from "../../i18n";
export type MeshPresence = "online" | "offline";

export interface MeshPresenceSummary {
  label: string;
  title: string;
}

export interface MeshPresenceMenuItem {
  value: MeshPresence;
  label: string;
  sub: string;
  active: boolean;
}

export function getMeshPresenceSummary(state: MeshPresence): MeshPresenceSummary {
  if (state === "online") {
    return {
      label: t("Online"),
      title: t("Mesh: online — visible to peers"),
    };
  }
  return {
    label: t("Offline"),
    title: t("Mesh: offline"),
  };
}

export function getMeshPresenceMenuItems(state: MeshPresence): MeshPresenceMenuItem[] {
  return [
    {
      value: "online",
      label: t("Online"),
      sub: "Visible to peers",
      active: state === "online",
    },
    {
      value: "offline",
      label: t("Offline"),
      sub: "Invisible to peers",
      active: state === "offline",
    },
  ];
}
