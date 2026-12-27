import { msg, t } from "../../i18n";

// Single source of truth for every "waiting" label in the UI.
export type BusyLabelKey =
  | "generic"
  | "tabBoot"
  | "chatPending"
  | "planLoad"
  | "planReconnect"
  | "eventLogLoad"
  | "memPending"
  | "meshPending"
  | "settingsPending"
  | "pickerPending"
  | "refreshing";

type BusyLabelMap = Record<BusyLabelKey, string>;

const en: BusyLabelMap = {
  generic: msg("Working"),
  tabBoot: msg("Starting session"),
  chatPending: msg("Thinking"),
  planLoad: msg("Loading plan"),
  planReconnect: msg("Reconnecting"),
  eventLogLoad: msg("Loading events"),
  memPending: msg("Loading memory"),
  meshPending: msg("Contacting peer"),
  settingsPending: msg("Loading"),
  pickerPending: msg("Loading"),
  refreshing: msg("Refreshing"),
};

export function getBusyLabels(_locale?: string): BusyLabelMap {
  return {
    generic: t(en.generic),
    tabBoot: t(en.tabBoot),
    chatPending: t(en.chatPending),
    planLoad: t(en.planLoad),
    planReconnect: t(en.planReconnect),
    eventLogLoad: t(en.eventLogLoad),
    memPending: t(en.memPending),
    meshPending: t(en.meshPending),
    settingsPending: t(en.settingsPending),
    pickerPending: t(en.pickerPending),
    refreshing: t(en.refreshing),
  };
}

export function busyLabel(key: BusyLabelKey, _locale?: string): string {
  return t(en[key]);
}
