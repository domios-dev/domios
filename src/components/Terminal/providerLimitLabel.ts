import { t } from "../../i18n";

export function providerLimitLabel(until: number): string {
  return t("Waiting for limit reset, {time}", {
    time: new Date(until).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }),
  });
}
