import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen } from "../lib/bridge";
import type { ProviderCliStatus } from "../lib/providerCli";
import { providerUpdateFailure } from "../lib/providerUpdateFailure";
import {
  applyProviderRunStates,
  providerRowId,
  providerUpdateRows,
  unavailableProviderUpdateRow,
  type ProviderCliCompletionEvent,
  type ProviderRunState,
  type ProviderUpdateRow,
} from "../lib/providerUpdateRows";

type Provider = { id: string; display_name: string };
type ProviderRowSeed = Pick<ProviderUpdateRow, "id" | "name" | "currentVersion" | "targetVersion" | "target">;

export function useProviderUpdateRows() {
  const [discovered, setDiscovered] = useState<ProviderUpdateRow[]>([]);
  const [runs, setRuns] = useState<Record<string, ProviderRunState>>({});
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const discoveredRef = useRef<ProviderUpdateRow[]>([]);
  discoveredRef.current = discovered;
  const runsRef = useRef<Record<string, ProviderRunState>>({});
  runsRef.current = runs;
  const generation = useRef(0);
  const mounted = useRef(false);
  const pending = useRef(false);
  const inFlight = useRef<Promise<ProviderUpdateRow[]> | null>(null);

  const markStarted = useCallback((row: ProviderRowSeed) => {
    setRuns(previous => {
      const next: Record<string, ProviderRunState> = {
        ...previous,
        [row.target.provider]: {
          id: row.id,
          provider: row.target.provider,
          name: row.name,
          state: "active",
          fromVersion: row.currentVersion,
          targetVersion: row.targetVersion,
        },
      };
      runsRef.current = next;
      return next;
    });
  }, []);

  const markFailed = useCallback((row: ProviderRowSeed, reason: string) => {
    setRuns(previous => {
      const next: Record<string, ProviderRunState> = {
        ...previous,
        [row.target.provider]: {
          id: row.id,
          provider: row.target.provider,
          name: row.name,
          state: "failed",
          fromVersion: row.currentVersion,
          targetVersion: row.targetVersion,
          failureReason: providerUpdateFailure(reason),
        },
      };
      runsRef.current = next;
      return next;
    });
  }, []);

  const clearOutcomes = useCallback(() => {
    setRuns(previous => {
      const activeOnly: Record<string, ProviderRunState> = {};
      for (const [key, value] of Object.entries(previous)) {
        if (value.state === "active") activeOnly[key] = value;
      }
      runsRef.current = activeOnly;
      return activeOnly;
    });
  }, []);

  const refresh = useCallback((): Promise<ProviderUpdateRow[]> => {
    pending.current = true;
    if (inFlight.current) return inFlight.current;
    const run = async () => {
      let result: ProviderUpdateRow[] = [];
      let failure: Error | null = null;
      try {
        while (pending.current) {
          pending.current = false;
          const request = generation.current;
          try {
            const providers = await invoke<Provider[]>("list_agent_providers", { metadataOnly: true });
            const next: ProviderUpdateRow[] = [];
            let sourceFailed = false;
            for (let offset = 0; offset < providers.length && generation.current === request; offset += 4) {
              const batch = await Promise.all(providers.slice(offset, offset + 4).map(async provider => {
                try {
                  const status = await invoke<ProviderCliStatus>("provider_cli_status", { providerId: provider.id, updates: true });
                  return { rows: providerUpdateRows(provider.id, provider.display_name, status), failed: false };
                } catch {
                  return { rows: [unavailableProviderUpdateRow(provider.id, provider.display_name)], failed: true };
                }
              }));
              next.push(...batch.flatMap(item => item.rows));
              sourceFailed ||= batch.some(item => item.failed);
            }
            if (generation.current !== request || !mounted.current) {
              failure = new Error("Provider update discovery superseded");
              continue;
            }
            discoveredRef.current = next;
            result = applyProviderRunStates(next, runsRef.current);
            failure = null;
            setDiscovered(next);
            setFailed(sourceFailed);
            setReady(true);
          } catch {
            if (generation.current === request && mounted.current) {
              setFailed(true);
              setDiscovered(previous => previous.map(row => ({ ...row, state: "last_known", canApply: false })));
              setReady(true);
            }
            failure = new Error("Provider update discovery unavailable");
          }
        }
        if (failure) throw failure;
        return result;
      } finally {
        inFlight.current = null;
      }
    };
    const current = run();
    inFlight.current = current;
    return current;
  }, []);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    const stops: (() => void)[] = [];
    void refresh().catch(() => {});

    const subscribe = <T,>(event: string, handler: (payload: T) => void) => {
      void listen<T>(event, evt => { handler(evt?.payload as T); })
        .then(stop => { if (active) stops.push(stop); else stop(); })
        .catch(() => {});
    };

    subscribe<{ provider?: string } | undefined>("provider-cli-started", payload => {
      const providerId = payload?.provider;
      if (providerId) {
        setRuns(previous => {
          const existing = discoveredRef.current.find(row => row.target.provider === providerId && row.target.profile === null);
          const prior = previous[providerId];
          const next: Record<string, ProviderRunState> = {
            ...previous,
            [providerId]: {
              id: existing?.id ?? prior?.id ?? providerRowId(providerId),
              provider: providerId,
              name: existing?.name ?? prior?.name ?? `${providerId} CLI`,
              state: "active",
              fromVersion: existing?.currentVersion ?? prior?.fromVersion ?? "Unknown",
              targetVersion: existing?.targetVersion ?? (prior && "targetVersion" in prior ? prior.targetVersion ?? null : null),
            },
          };
          runsRef.current = next;
          return next;
        });
      }
      void refresh().catch(() => {});
    });

    subscribe<ProviderCliCompletionEvent | undefined>("provider-cli-completed", payload => {
      const providerId = payload?.provider;
      if (providerId && (payload.operation === undefined || payload.operation === "update")) {
        if (payload.success === true || payload.success === false) {
          setRuns(previous => {
            const existing = discoveredRef.current.find(row => row.target.provider === providerId && row.target.profile === null);
            const prior = previous[providerId];
            const id = existing?.id ?? prior?.id ?? providerRowId(providerId);
            const name = existing?.name ?? prior?.name ?? `${payload.status?.display_name ?? providerId} CLI`;
            const fromVersion = payload.old_version ?? prior?.fromVersion ?? existing?.currentVersion;
            const targetVersion = existing?.targetVersion ?? (prior && "targetVersion" in prior ? prior.targetVersion ?? null : null);
            const entry: ProviderRunState = payload.success === true
              ? {
                  id,
                  provider: providerId,
                  name,
                  state: "completed",
                  fromVersion,
                  newVersion: payload.new_version ?? payload.status?.detected_version ?? null,
                }
              : {
                  id,
                  provider: providerId,
                  name,
                  state: "failed",
                  fromVersion,
                  targetVersion,
                  failureReason: providerUpdateFailure(payload.summary ?? "Update failed"),
                };
            const next = { ...previous, [providerId]: entry };
            runsRef.current = next;
            return next;
          });
        } else {
          setRuns(previous => {
            if (previous[providerId]?.state !== "active") return previous;
            const next = { ...previous };
            delete next[providerId];
            runsRef.current = next;
            return next;
          });
        }
      }
      void refresh().catch(() => {});
    });

    subscribe<unknown>("provider-cli-update-available", () => {
      void refresh().catch(() => {});
    });

    const reset = () => {
      generation.current++;
      pending.current = false;
      discoveredRef.current = [];
      runsRef.current = {};
      setDiscovered([]);
      setRuns({});
      setReady(false);
      setFailed(true);
    };
    const rebind = () => { void refresh().catch(() => {}); };
    window.addEventListener("codeterm-peer-switch-reset", reset);
    window.addEventListener("codeterm-peer-switch-rebind", rebind);
    return () => {
      active = false;
      mounted.current = false;
      generation.current++;
      pending.current = false;
      stops.forEach(stop => stop());
      window.removeEventListener("codeterm-peer-switch-reset", reset);
      window.removeEventListener("codeterm-peer-switch-rebind", rebind);
    };
  }, [refresh]);

  const rows = applyProviderRunStates(discovered, runs);
  return { rows, ready, refresh, failed, markStarted, markFailed, clearOutcomes };
}
