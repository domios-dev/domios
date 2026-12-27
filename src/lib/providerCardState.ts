import type { ProviderDescriptor } from "./types";
import { providerAvailability } from "./providerAvailability";
import { t } from "../i18n";

export function providerCardState(provider: Pick<ProviderDescriptor, "availability" | "availability_checking">) {
  if (provider.availability_checking) return { state: "loading", label: t("Checking installation…") } as const;
  const state = providerAvailability(provider);
  return { state, label: state === "available" ? t("Installed") : state === "unavailable" ? t("Not installed") : t("Availability unknown") };
}
