import { useCallback, useEffect, useMemo, useState } from "react";
import { Users } from "lucide-react";
import { teamTemplatesTransport } from "../../lib/transport/orchestrationRuntime";
import { openTemplatePreview } from "../../lib/teamTemplates/pendingPreview";
import { templateSource, templateTitle, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import { TemplateIcon } from "../TeamTemplates/TemplateIcon";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { HubCard } from "./HubCard";
import { HubDetailSheet } from "./HubDetailSheet";
import {
  buildLiveTeamModels,
  buildStoreAppItems,
  templateCardMeta,
  type LiveTeamCardModel,
  type TeamsFilter,
} from "./storeModel";
import type { StoreAppsData } from "./StoreAppsTab";
import { useOptionalMuxActions, useOptionalMuxSnapshot } from "./useOptionalMux";

type TeamSelection =
  | { kind: "live"; team: LiveTeamCardModel }
  | { kind: "template"; template: TemplateSummary };

export function StoreTeamsTab({
  visible,
  appsData,
  filter,
  query,
  onClearSearch,
  selectedId,
  onSelectId,
}: {
  visible: boolean;
  appsData: StoreAppsData;
  filter: TeamsFilter;
  query: string;
  onClearSearch: () => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
}) {
  const mux = useOptionalMuxSnapshot();
  const muxActions = useOptionalMuxActions();
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTemplates = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const result = await teamTemplatesTransport().list(signal ? { signal } : undefined);
      if (signal?.aborted) return;
      setTemplates(Array.isArray(result?.templates) ? result.templates : []);
      setError(null);
      setLoaded(true);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
      setLoaded(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void loadTemplates(controller.signal);
    return () => controller.abort();
  }, [visible, loadTemplates]);

  const appCountByTeam = useMemo(() => {
    const counts = new Map<string, number>();
    for (const app of buildStoreAppItems(appsData.response, mux)) {
      if (!app.teamId) continue;
      counts.set(app.teamId, (counts.get(app.teamId) ?? 0) + 1);
    }
    return counts;
  }, [appsData.response, mux]);

  const liveTeams = useMemo(() => buildLiveTeamModels(mux, appCountByTeam), [mux, appCountByTeam]);

  const q = query.trim().toLowerCase();

  const visibleLiveTeams = useMemo(() => {
    if (filter === "templates") return [];
    return liveTeams.filter((team) => {
      if (filter === "running" && team.status !== "running") return false;
      if (!q) return true;
      return [team.name, team.description, team.meta, team.workspaceName]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [filter, liveTeams, q]);

  const visibleTemplates = useMemo(() => {
    if (filter === "running") return [];
    return templates.filter((tpl) => {
      if (!q) return true;
      return [templateTitle(tpl), tpl.name, tpl.description, ...(tpl.worker_names ?? []), ...(tpl.skill_names ?? [])]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [filter, templates, q]);

  const selection: TeamSelection | null = useMemo(() => {
    if (!selectedId) return null;
    if (selectedId.startsWith("team:")) {
      const id = selectedId.slice("team:".length);
      const team = liveTeams.find((item) => item.id === id);
      return team ? { kind: "live", team } : null;
    }
    if (selectedId.startsWith("tpl:")) {
      const key = selectedId.slice("tpl:".length);
      const template = templates.find((item) => `${item.name}@${item.version}` === key);
      return template ? { kind: "template", template } : null;
    }
    return null;
  }, [liveTeams, selectedId, templates]);

  const handleOpenLiveTeam = useCallback(
    (team: LiveTeamCardModel) => {
      muxActions?.setActiveWorkspace(team.workspaceId);
      if (team.anchorTabId) {
        window.dispatchEvent(
          new CustomEvent("codeterm:focus-tab", {
            detail: { tabId: team.anchorTabId, workspaceId: team.workspaceId },
          }),
        );
      }
    },
    [muxActions],
  );

  const handleUseTemplate = useCallback(
    (template: TemplateSummary) => {
      const activeWorkspace =
        mux.workspaces.find((ws) => ws.id === mux.activeWorkspaceId)
        ?? mux.workspaces.find((ws) => !ws.protected)
        ?? mux.workspaces[0]
        ?? { id: "general", cwd: null };
      openTemplatePreview(
        { id: activeWorkspace.id, cwd: activeWorkspace.cwd ?? null },
        { name: template.name, version: template.version },
      );
    },
    [mux.activeWorkspaceId, mux.workspaces],
  );

  const hasAnyVisible = visibleLiveTeams.length > 0 || visibleTemplates.length > 0;

  return (
    <>
      {loading && !loaded && (
        <div className="store-empty-copy" data-testid="store-teams-loading">
          Loading teams…
        </div>
      )}
      {error && (
        <div data-testid="store-teams-error">
          <InlineErrorNotice
            error={error}
            operation="loading team templates"
            role="alert"
            actions={[{ label: "Retry", onClick: () => { void loadTemplates(); } }]}
          />
        </div>
      )}

      {!hasAnyVisible ? (
        q ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>No teams match &quot;{query.trim()}&quot;.</span>
            <button type="button" className="store-btn-sec" onClick={onClearSearch}>
              Clear search
            </button>
          </div>
        ) : loaded ? (
          <p className="store-empty-copy" data-testid="store-teams-empty">
            No teams or templates available yet.
          </p>
        ) : null
      ) : (
        <>
          {visibleLiveTeams.length > 0 && (
            <section data-testid="store-teams-live-section">
              <div className="store-sec-head is-first">
                <h3 className="store-sec-title">Your teams</h3>
              </div>
              <div className="store-card-grid">
                {visibleLiveTeams.map((team) => {
                  const key = `team:${team.id}`;
                  return (
                    <HubCard
                      key={key}
                      title={team.name}
                      description={team.description}
                      icon={<Users size={19} strokeWidth={1.75} aria-hidden="true" />}
                      status={team.status}
                      selected={selectedId === key}
                      onSelect={() => onSelectId(selectedId === key ? null : key)}
                      dataAttributes={{
                        "data-testid": "store-team-card",
                        "data-team-id": team.id,
                      }}
                      meta={<span className="store-meta-text">{team.meta}</span>}
                      action={{
                        label: "Open",
                        testId: "store-team-open-btn",
                        onClick: () => handleOpenLiveTeam(team),
                      }}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {visibleTemplates.length > 0 && (
            <section data-testid="store-teams-templates-section">
              <div className={`store-sec-head${visibleLiveTeams.length === 0 ? " is-first" : ""}`}>
                <h3 className="store-sec-title">Templates</h3>
              </div>
              <div className="store-card-grid">
                {visibleTemplates.map((template) => {
                  const key = `tpl:${template.name}@${template.version}`;
                  return (
                    <HubCard
                      key={key}
                      title={templateTitle(template)}
                      description={template.description}
                      icon={<TemplateIcon icon={template.icon} size={32} />}
                      selected={selectedId === key}
                      onSelect={() => onSelectId(selectedId === key ? null : key)}
                      dataAttributes={{
                        "data-testid": "store-template-card",
                        "data-template-name": template.name,
                      }}
                      meta={<span className="store-meta-text">{templateCardMeta(template)}</span>}
                      action={{
                        label: "Use template",
                        testId: "store-template-use-btn",
                        onClick: () => handleUseTemplate(template),
                      }}
                    />
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}

      <HubDetailSheet
        open={selection !== null}
        title={
          selection?.kind === "live"
            ? selection.team.name
            : selection?.kind === "template"
              ? templateTitle(selection.template)
              : ""
        }
        icon={
          selection?.kind === "live" ? (
            <Users size={24} strokeWidth={1.75} aria-hidden="true" />
          ) : selection?.kind === "template" ? (
            <TemplateIcon icon={selection.template.icon} size={40} />
          ) : undefined
        }
        subtitle={
          selection?.kind === "live" ? (
            <span>{selection.team.meta}</span>
          ) : selection?.kind === "template" ? (
            <span>
              {templateSource(selection.template).label} · {templateCardMeta(selection.template)}
            </span>
          ) : null
        }
        status={selection?.kind === "live" ? selection.team.status : null}
        onClose={() => onSelectId(null)}
        primaryAction={
          selection?.kind === "live"
            ? {
                label: "Open",
                testId: "store-sheet-team-open",
                onClick: () => handleOpenLiveTeam(selection.team),
              }
            : selection?.kind === "template"
              ? {
                  label: "Use template",
                  testId: "store-sheet-template-use",
                  onClick: () => handleUseTemplate(selection.template),
                }
              : null
        }
        description={
          selection?.kind === "live"
            ? selection.team.description
            : selection?.kind === "template"
              ? selection.template.description
              : null
        }
        capabilities={
          selection?.kind === "live"
            ? selection.team.memberTitles.map((member) => `Member: ${member}`)
            : selection?.kind === "template"
              ? [
                  ...(selection.template.when ?? []),
                  ...(selection.template.worker_names ?? []).map((name) => `Role: ${name}`),
                  ...(selection.template.skill_names ?? []).map((skill) => `Skill: ${skill}`),
                ]
              : []
        }
        usedBy={
          selection?.kind === "live"
            ? [
                {
                  key: selection.team.workspaceId,
                  label: selection.team.workspaceName,
                  icon: <Users size={13} strokeWidth={1.8} aria-hidden="true" />,
                },
              ]
            : []
        }
        versionSummary={
          selection?.kind === "template"
            ? `${selection.template.name} · v${selection.template.version}${selection.template.channel ? ` · ${selection.template.channel}` : ""}`
            : selection?.kind === "live"
              ? `Team ${selection.team.id} · ${selection.team.workspaceName}`
              : null
        }
      />
    </>
  );
}
