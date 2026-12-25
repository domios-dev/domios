import { formatCreditHours } from "./stateModel";
import type { CloudPromoRedemption } from "./types";
import { t } from "../../i18n";

export function normalizePromoCodeInput(raw: string): string {
  return raw.trim().toUpperCase();
}

export function promoRefusalMessage(code: string | null | undefined): string {
  switch (code) {
    case "invalid_code":
      return t("Code not recognized. Check for typos and try again.");
    case "expired":
      return t("This code has expired.");
    case "already_redeemed":
      return t("You've already redeemed this code.");
    case "disabled":
    case "exhausted":
      return t("This code is no longer active.");
    case "spend_cap_exceeded":
      return t("This code would exceed your monthly spend limit.");
    case "rate_limited":
    case "rate-limited":
      return t("Too many attempts. Try again in a moment.");
    default:
      return t("Couldn't redeem this code. Try again.");
  }
}

export interface PromoRedeemOutcomeView {
  kind: "success" | "error";
  message: string;
}

export function promoRedeemOutcome(redemption: CloudPromoRedemption, submittedCode: string): PromoRedeemOutcomeView {
  if (redemption.already_redeemed) {
    return { kind: "error", message: promoRefusalMessage("already_redeemed") };
  }
  const displayCode = normalizePromoCodeInput(submittedCode);
  return {
    kind: "success",
    message: t("Added {hours} from {code}.", { hours: formatCreditHours(redemption.hours), code: displayCode }),
  };
}
