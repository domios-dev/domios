import { useCallback, useMemo, type CSSProperties } from "react";
import { Workflow } from "lucide-react";
import { BLUEPRINT_CHAT_CONNECTION, hostAutomationAdapter } from "../Automation/hostAdapter";
import { pipelineModel } from "../Automation/pipelineModel";
import { requestOpenJob } from "../Jobs/openJobEvent";
import { useWorkspaceGraphSelection } from "../Jobs/useWorkspaceGraphs";
import { sameTabBlueprints, tabBlueprints } from "./tabBlueprintsModel";
import { t } from "../../i18n";

const NO_SOURCES: readonly string[] = [];

export function BlueprintChatCards({ tabId, workspaceId }: { tabId: string; workspaceId: string | null }) {
  const sources = useMemo(() => workspaceId ? [workspaceId] : NO_SOURCES, [workspaceId]);
  const select = useCallback((graphs: Parameters<typeof tabBlueprints>[0]) => tabBlueprints(graphs, tabId), [tabId]);
  const owned = useWorkspaceGraphSelection(hostAutomationAdapter, BLUEPRINT_CHAT_CONNECTION, sources, select, sameTabBlueprints);
  const blueprints = useMemo(() => owned.map((entry) => ({ ...entry, pipeline: pipelineModel(entry.blueprint) })), [owned]);
  if (blueprints.length === 0) return null;
  return <section aria-label="Blueprint activity" className="my-2 space-y-2">
    {blueprints.map(({ blueprint, workspaceId: ownerWorkspaceId, pipeline }) => {
      const chain = pipeline.nodes.map((node) => node.kind === "result" ? node.targetSummary ?? t("Result") : node.title).join(" → ");
      return <article key={blueprint.id} className="ct-card px-3 py-2" style={{ "--ct-card-tone": "var(--ct-tone-blueprint)" } as CSSProperties}>
        <div className="flex items-center gap-2 text-xs text-[var(--ct-muted-fg)]"><Workflow size={13} aria-hidden="true" className="text-[var(--ct-card-tone)]" /><span>{t("Blueprint · {state}", { state: blueprint.state })}</span></div>
        <h3 className="mt-1 truncate text-sm font-semibold" title={pipeline.name}>{pipeline.name}</h3>
        <p className="truncate text-xs text-[var(--ct-muted-fg)]" title={chain}>{chain}</p>
        <button type="button" className="mt-1 text-xs font-medium text-[var(--ct-accent)] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]" aria-label={t("Open Blueprint {name}", { name: pipeline.name })} onClick={() => requestOpenJob({ workspaceId: ownerWorkspaceId, target: { teamId: blueprint.owner?.team_id ?? null, blueprintId: blueprint.id } })}>Open Blueprint</button>
      </article>;
    })}
  </section>;
}
