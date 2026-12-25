import { memo } from "react";
import { ContextUsageBubble } from "../Usage/ContextUsageBubble";
import { contextUsage } from "../Usage/contextUsage";
import { t } from "../../i18n";

export const ComposerContextMeter = memo(function ComposerContextMeter({ context, providerLabel }: { context: unknown; providerLabel?: string }) {
  const usage = contextUsage(context, null);
  return usage ? <ContextUsageBubble title={providerLabel ? t("{providerLabel} usage", { providerLabel }) : t("Context window")} usage={usage} capturedAt={null} /> : null;
});
