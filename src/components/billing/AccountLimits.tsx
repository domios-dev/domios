import type { FreeLimits } from "./freeLimitModel";
import type { AccountUsage } from "./useAccountUsage";
import { LimitAmount } from "./LimitAmount";
import { t } from "../../i18n";

export function AccountLimits({ limits, usage = {} }: { limits: FreeLimits | null; usage?: AccountUsage }) {
  if (!limits) return null;
  const entries: [string, keyof AccountUsage, number | null | undefined][] = [
    [t("Workspaces"), "workspaces", limits.max.workspaces], [t("Teams"), "teams", limits.max.teams],
    [t("Concurrent tabs"), "agent.tabs", limits.max["agent.tabs"]], [t("Mesh machines"), "mesh.machines", limits.meshMax],
    [t("Memory items"), "mem.items", limits.memoryMax],
  ];
  return <dl aria-label="Your plan limits" className="m-0 grid w-full grid-cols-[max-content_max-content_minmax(0,1fr)] items-baseline gap-x-6 gap-y-2 text-xs">
    {entries.filter(([, , max]) => max !== undefined).map(([name, key, max]) => {
      const used = usage[key];
      return <div key={key} className="col-span-3 grid grid-cols-subgrid items-baseline">
        <dt className="text-[var(--ct-muted-fg)]">{name}</dt>
        <dd className="col-span-2 m-0 grid grid-cols-subgrid items-baseline whitespace-nowrap tabular-nums">
          <span className="text-right text-[var(--ct-fg)]">{used !== undefined && <>{used} / </>}<LimitAmount amount={max ?? null} /></span>
          <span className="text-[var(--ct-muted-fg)]">{used !== undefined && max != null ? ` (${t("{count} left", { count: Math.max(0, max - used) })})` : null}</span>
        </dd>
      </div>;
    })}
  </dl>;
}
