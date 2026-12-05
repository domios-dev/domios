import { memo } from "react";
import { ContextUsageBubble } from "../Usage/ContextUsageBubble";
import { contextUsage } from "../Usage/contextUsage";

export const ComposerContextMeter = memo(function ComposerContextMeter({ context, providerLabel }: { context: unknown; providerLabel?: string }) {
  const usage = contextUsage(context, null);
  return usage ? <ContextUsageBubble title={providerLabel ? `${providerLabel} usage` : "Context window"} usage={usage} capturedAt={null} /> : null;
});
