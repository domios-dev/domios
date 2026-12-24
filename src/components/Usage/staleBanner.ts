import type { UsageSnapshot } from "../../types/usage";
import { t } from "../../i18n";
import {
  CAPABILITY_DENIED_KIND,
  PLUGIN_UNAVAILABLE_KIND,
  SOURCE_UNAVAILABLE_KIND,
  usageFailureDetail,
  usageFailureKind,
  usageFailureLabel,
} from "./UsageTable";

/// Cause codes for the stale banner. `data-usage-stale-cause` carries the code,
/// so the reason a gauge stopped moving is assertable without pinning wording.
export const STALE_CAUSE_UNKNOWN = "unknown";
export const STALE_CAUSE_PROBE_FAILED = "probe-failed";
export const STALE_CAUSE_CAPABILITY_DENIED = "capability-denied";
export const STALE_CAUSE_PLUGIN_UNAVAILABLE = "plugin-unavailable";

export interface StaleBannerCopy {
  cause: string;
  headline: string;
  detail: string | null;
}

/// A number that quietly stops moving is the worst failure this panel has: the
/// last probe's failure rides on the row, so staleness always names its cause.
export function staleBannerCopy(snapshot: UsageSnapshot): StaleBannerCopy {
  const kind = usageFailureKind(snapshot);
  if (!kind) {
    return { cause: STALE_CAUSE_UNKNOWN, headline: t("Data may be outdated"), detail: null };
  }
  if (kind === CAPABILITY_DENIED_KIND) {
    return {
      cause: STALE_CAUSE_CAPABILITY_DENIED,
      headline: t("Not updating"),
      detail: t(
        "The {provider} plugin is unverified, so it runs confined and was denied access it needs. Reinstall it from the official channel to restore this panel.",
        { provider: snapshot.provider },
      ),
    };
  }
  const reason = usageFailureDetail(snapshot);
  if (kind === PLUGIN_UNAVAILABLE_KIND) {
    return {
      cause: STALE_CAUSE_PLUGIN_UNAVAILABLE,
      headline: t("Not updating"),
      detail: reason
        ? t("The {provider} plugin could not load: {reason}", { provider: snapshot.provider, reason })
        : t("The {provider} plugin could not load.", { provider: snapshot.provider }),
    };
  }
  if (kind === SOURCE_UNAVAILABLE_KIND && reason) {
    return { cause: STALE_CAUSE_PROBE_FAILED, headline: t("Not updating"), detail: t("Usage cannot be read: {reason}", { reason }) };
  }
  return {
    cause: STALE_CAUSE_PROBE_FAILED,
    headline: t("Not updating"),
    detail: t("The last usage probe {status}.", { status: usageFailureLabel(snapshot) }),
  };
}
