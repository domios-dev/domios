import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen } from "../lib/bridge";
import type { ProviderCliStatus } from "../lib/providerCli";
import { providerUpdateRows, unavailableProviderUpdateRow, type ProviderUpdateRow } from "../lib/providerUpdateRows";

type Provider = { id: string; display_name: string };

export function useProviderUpdateRows() {
  const [rows, setRows] = useState<ProviderUpdateRow[]>([]);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  const pending = useRef(false);
  const inFlight = useRef<Promise<ProviderUpdateRow[]> | null>(null);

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
            result = next;
            failure = null;
            setRows(next);
            setFailed(sourceFailed);
          } catch {
            if (generation.current === request && mounted.current) {
              setFailed(true);
              setRows(previous => previous.map(row => ({ ...row, state: "last_known", canApply: false, lastKnown: "Update availability unknown" })));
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
    for (const event of ["provider-cli-started", "provider-cli-completed", "provider-cli-update-available"]) {
      void listen(event, () => { void refresh().catch(() => {}); }).then(stop => { if (active) stops.push(stop); else stop(); }).catch(() => {});
    }
    const reset = () => { generation.current++; pending.current = false; setRows([]); setFailed(true); };
    const rebind = () => { void refresh().catch(() => {}); };
    window.addEventListener("codeterm-peer-switch-reset", reset);
    window.addEventListener("codeterm-peer-switch-rebind", rebind);
    return () => { active = false; mounted.current = false; generation.current++; pending.current = false; stops.forEach(stop => stop()); window.removeEventListener("codeterm-peer-switch-reset", reset); window.removeEventListener("codeterm-peer-switch-rebind", rebind); };
  }, [refresh]);
  return { rows, refresh, failed };
}
