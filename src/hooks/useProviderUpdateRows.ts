import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen } from "../lib/bridge";
import type { ProviderCliStatus } from "../lib/providerCli";
import { providerUpdateRows, type ProviderUpdateRow } from "../lib/providerUpdateRows";

export function useProviderUpdateRows() {
  const [rows, setRows] = useState<ProviderUpdateRow[]>([]);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const providers = await invoke<{ id: string; display_name: string }[]>("list_agent_providers", { metadataOnly: true });
      const next: ProviderUpdateRow[] = [];
      for (let offset = 0; offset < providers.length; offset += 4) {
        const batch = await Promise.all(providers.slice(offset, offset + 4).map(async provider => {
          try {
            const status = await invoke<ProviderCliStatus>("provider_cli_status", { providerId: provider.id, updates: true });
            return providerUpdateRows(provider.id, provider.display_name, status);
          } catch { throw new Error(`Could not check ${provider.id}`); }
        }));
        next.push(...batch.flat());
      }
      if (sequence.current === request) { setRows(next); setFailed(false); }
      return next;
    } catch {
      if (sequence.current === request) {
        setFailed(true);
        setRows(previous => previous.map(row => ({ ...row, state: "last_known", canApply: false, lastKnown: "Update availability unknown" })));
      }
      throw new Error("Provider update discovery unavailable");
    }
  }, []);
  useEffect(() => {
    let active = true;
    const stops: (() => void)[] = [];
    void refresh().catch(() => {});
    for (const event of ["provider-cli-started", "provider-cli-completed", "provider-cli-update-available"]) {
      void listen(event, () => { void refresh().catch(() => {}); }).then(stop => { if (active) stops.push(stop); else stop(); }).catch(() => {});
    }
    const reset = () => { sequence.current++; setRows([]); setFailed(true); };
    const rebind = () => { void refresh().catch(() => {}); };
    window.addEventListener("codeterm-peer-switch-reset", reset);
    window.addEventListener("codeterm-peer-switch-rebind", rebind);
    return () => { active = false; sequence.current++; stops.forEach(stop => stop()); window.removeEventListener("codeterm-peer-switch-reset", reset); window.removeEventListener("codeterm-peer-switch-rebind", rebind); };
  }, [refresh]);
  return { rows, refresh, failed };
}
