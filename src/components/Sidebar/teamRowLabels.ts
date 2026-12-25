import { t } from "../../i18n";

export type TerminalOrigin =
  | { kind: "tab"; id: string; label: string }
  | { kind: "closed"; id: string }
  | { kind: "unknown" };

/** Who started a team terminal, named by tab title; a closed creator keeps its id only as a tooltip. */
export function terminalOrigin(creatorId: string | null, creatorTitle: string | null | undefined, creatorOpen: boolean): TerminalOrigin {
  if (!creatorId) return { kind: "unknown" };
  if (!creatorOpen) return { kind: "closed", id: creatorId };
  return { kind: "tab", id: creatorId, label: creatorTitle?.trim() || t("Untitled tab") };
}

export function cronReportTitle(targetTabId: string | null | undefined, targetTitle: string | null | undefined): string {
  if (!targetTabId) return t("Runs in a private cron worker");
  const title = targetTitle?.trim();
  return title ? t("Reports to {title}", { title }) : t("Reports to a closed tab");
}
