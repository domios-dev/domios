import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../lib/bridge";
import type { ModelGroupUsage } from "../lib/types";
import { scopedUsageArgs, subscribeUsageUpdates, useUsageMachine } from "./usageMachine";
import { createUsageReadings, sameJson, type UsageReading } from "./usageReadings";

const EMPTY_USAGE: ModelGroupUsage[] = [];
const readings = createUsageReadings<ModelGroupUsage[]>(sameJson);

export function modelGroupUsageFromResponse(result: unknown): ModelGroupUsage[] {
  return Array.isArray(result) ? (result as ModelGroupUsage[]) : EMPTY_USAGE;
}

export interface ProviderModelUsageState {
  usage: ModelGroupUsage[];
  /** Re-reads the provider's own usage source; the capsule's refresh action. */
  refresh: () => void;
}

export function useProviderModelUsageState(
  providerId: string | null,
  enabled = true,
  accountId: string | null = null,
): ProviderModelUsageState {
  const peerId = useUsageMachine();
  const scope = JSON.stringify([peerId, providerId, accountId]);
  const [reading, setReading] = useState<UsageReading<ModelGroupUsage[]> | null>(() => readings.initial(scope));
  const [refreshToken, setRefreshToken] = useState(0);
  const readSequence = useRef(0);
  const refresh = useCallback(() => setRefreshToken((v) => v + 1), []);

  useEffect(() => {
    if (!providerId || !enabled) return;
    let active = true;
    let stop: (() => void) | undefined;
    void subscribeUsageUpdates(peerId, providerId, accountId, () => {
      if (active) refresh();
    }, () => {
      ++readSequence.current;
      readings.forget(scope);
      setReading(null);
    }).then(unlisten => { if (active) stop = unlisten; else unlisten(); });
    return () => { active = false; stop?.(); };
  }, [providerId, enabled, accountId, peerId, refresh]);

  useEffect(() => {
    if (!providerId || !enabled) return;
    const read = ++readSequence.current;
    const publish = (usage: ModelGroupUsage[]) => {
      if (read === readSequence.current) setReading(readings.remember(scope, usage));
    };
    void invoke<unknown>("provider_model_usage", { providerId, accountId: accountId ?? undefined, ...scopedUsageArgs(peerId) })
      .then(result => publish(modelGroupUsageFromResponse(result)), () => publish(EMPTY_USAGE));
    return () => {
      ++readSequence.current;
    };
  }, [providerId, enabled, accountId, peerId, scope, refreshToken]);

  const usage = enabled && reading?.scope === scope ? reading.value : EMPTY_USAGE;
  return { usage, refresh };
}

export function useProviderModelUsage(providerId: string | null): ModelGroupUsage[] {
  return useProviderModelUsageState(providerId).usage;
}
