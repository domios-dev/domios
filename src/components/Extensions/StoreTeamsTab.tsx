import { useCallback, useEffect, useMemo, useState } from "react";
import { AppWindow, Bot, CalendarClock, Sparkles, Users } from "lucide-react";
import { teamTemplatesTransport } from "../../lib/transport/orchestrationRuntime";
import { openTemplatePreview } from "../../lib/teamTemplates/pendingPreview";
import { templateSource, templateTitle, type TemplateSummary } from "../../lib/teamTemplates/startModel";
import { AgentIcon } from "../AgentIcon";
import { AppIcon } from "../Apps/appIcons";
import { TemplateIcon } from "../TeamTemplates/TemplateIcon";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { HubCard, StatusInline, TeamMemberStack } from "./HubCard";
import { HubDetailSheet } from "./HubDetailSheet";
import {
  buildLiveTeamModels,
  buildStoreAppItems,
  sanitizeStoreCopy,
  templateCardMeta,
  templateSummaryText,
  type LiveTeamAppRef,
  type LiveTeamCardModel,
  type TeamsFilter,
} from "./storeModel";
import type { StoreAppsData } from "./StoreAppsTab";
import { useOptionalMuxActions, useOptionalMuxSnapshot } from "./useOptionalMux";
import { t } from "../../i18n";

type TeamSelection =
  | { kind: "live"; team: LiveTeamCardModel }
  | { kind: "template"; template: TemplateSummary };

export function StoreTeamsTab({
  visible,
  refreshNonce = 0,
  appsData,
  filter,
  query,
  onClearSearch,
  selectedId,
  onSelectId,
}: {
  visible: boolean;
  refreshNonce?: number;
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
  }, [visible, refreshNonce, loadTemplates]);

  const appsByTeam = useMemo(() => {
    const map = new Map<string, LiveTeamAppRef[]>();
    for (const app of buildStoreAppItems(appsData.response, mux)) {
      if (!app.teamId) continue;
      const list = map.get(app.teamId) ?? [];
      list.push({
        id: app.id,
        title: app.title,
        icon: app.icon,
        running: app.status === "running",
      });
      map.set(app.teamId, list);
    }
    return map;
  }, [appsData.response, mux]);

  const liveTeams = useMemo(() => buildLiveTeamModels(mux, appsByTeam), [mux, appsByTeam]);

  const q = query.trim().toLowerCase();

  const visibleLiveTeams = useMemo(() => {
    if (filter === "templates") return [];
    return liveTeams.filter((team) => {
      if (!q) return true;
      return [team.name, team.description, team.meta, team.workspaceName, ...team.memberTitles]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [filter, liveTeams, q]);

  const visibleTemplates = useMemo(() => {
    if (filter === "yours") return [];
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
        <div className="store-notice-slot" data-testid="store-teams-error">
          <InlineErrorNotice
            error={error}
            operation={t("loading team templates")}
            role="alert"
            actions={[{ label: t("Retry"), onClick: () => { void loadTemplates(); } }]}
          />
        </div>
      )}

      {!hasAnyVisible ? (
        q ? (
          <div className="store-empty-search" data-testid="store-empty-search">
            <span>{t('No teams match "{query}".', { query: query.trim() })}</span>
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
                <h3 className="store-sec-title">
                  <span>Your teams</span>
                  <span className="store-sec-count">· {visibleLiveTeams.length}</span>
                </h3>
              </div>
              <div className="store-card-grid">
                {visibleLiveTeams.map((team) => {
                  const key = `team:${team.id}`;
                  return (
                    <HubCard
                      key={key}
                      title={team.name}
                      description={team.description}
                      icon={<Users size={22} strokeWidth={1.75} aria-hidden="true" />}
                      iconAccent="#60a5fa"
                      status={team.status}
                      statusLabel={team.status === "idle" ? t("not running") : undefined}
                      selected={selectedId === key}
                      onSelect={() => onSelectId(selectedId === key ? null : key)}
                      dataAttributes={{
                        "data-testid": "store-team-card",
                        "data-team-id": team.id,
                      }}
                      meta={
                        <>
                          <TeamMemberStack members={team.members} surface="card" />
                          <span className="store-meta-text">{team.meta}</span>
                        </>
                      }
                      action={{
                        label: t("Open", undefined, "action"),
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
                <h3 className="store-sec-title">
                  <span>Templates</span>
                  <span className="store-sec-count">· {visibleTemplates.length}</span>
                </h3>
              </div>
              <div className="store-card-grid">
                {visibleTemplates.map((template) => {
                  const key = `tpl:${template.name}@${template.version}`;
                  return (
                    <HubCard
                      key={key}
                      title={templateTitle(template)}
                      description={templateSummaryText(template, templateTitle(template))}
                      icon={<TemplateIcon icon={template.icon} size={28} />}
                      iconAccent="#a78bfa"
                      selected={selectedId === key}
                      onSelect={() => onSelectId(selectedId === key ? null : key)}
                      dataAttributes={{
                        "data-testid": "store-template-card",
                        "data-template-name": template.name,
                      }}
                      meta={<span className="store-meta-text">{templateCardMeta(template)}</span>}
                      action={{
                        label: t("Use template"),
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
            <Users size={28} strokeWidth={1.75} aria-hidden="true" />
          ) : selection?.kind === "template" ? (
            <TemplateIcon icon={selection.template.icon} size={36} />
          ) : undefined
        }
        iconAccent={selection?.kind === "live" ? "#60a5fa" : "#a78bfa"}
        subtitle={
          selection?.kind === "live" ? (
            <span>{selection.team.workspaceName} · {selection.team.meta}</span>
          ) : selection?.kind === "template" ? (
            <span>
              {templateSource(selection.template).label} · {templateCardMeta(selection.template)}
            </span>
          ) : null
        }
        headerExtra={
          selection?.kind === "live" && selection.team.members.some((member) => Boolean(member.agentType?.trim())) ? (
            <TeamMemberStack members={selection.team.members} surface="sheet" />
          ) : null
        }
        status={selection?.kind === "live" ? selection.team.status : null}
        statusLabel={selection?.kind === "live" && selection.team.status === "idle" ? t("not running") : undefined}
        onClose={() => onSelectId(null)}
        primaryAction={
          selection?.kind === "live"
            ? {
                label: t("Open team"),
                testId: "store-sheet-team-open",
                onClick: () => handleOpenLiveTeam(selection.team),
              }
            : selection?.kind === "template"
              ? {
                  label: t("Use template"),
                  testId: "store-sheet-template-use",
                  onClick: () => handleUseTemplate(selection.template),
                }
              : null
        }
        aboutTitle={t("Mission")}
        description={
          selection?.kind === "live"
            ? selection.team.description
            : selection?.kind === "template"
              ? sanitizeStoreCopy(selection.template.description)
              : null
        }
        capabilities={
          selection?.kind === "template"
            ? [
                ...(selection.template.when ?? []).map((item) => ({
                  key: `when:${item}`,
                  label: sanitizeStoreCopy(item),
                  icon: <Sparkles size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                })),
                ...(selection.template.skill_names ?? []).map((skill) => ({
                  key: `skill:${skill}`,
                  label: skill,
                  meta: t("Skill"),
                  icon: <Sparkles size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                })),
              ]
            : []
        }
        overviewExtra={
          selection?.kind === "live" ? (
            <>
              <section className="store-sheet-sec" aria-label="Members" data-testid="store-sheet-team-members">
                <h4 className="store-sheet-sec-title">Members</h4>
                {selection.team.members.length === 0 ? (
                  <p className="store-sheet-desc">No active members in this team yet.</p>
                ) : (
                  <ul className="store-sheet-list">
                    {selection.team.members.map((member) => (
                      <li key={member.tabId} className="store-sheet-row">
                        <span className="store-sheet-row-icon" aria-hidden="true">
                          {member.agentType ? (
                            <AgentIcon providerId={member.agentType} title={member.title} style={{ fontSize: 15 }} />
                          ) : (
                            <Bot size={16} strokeWidth={1.75} />
                          )}
                        </span>
                        <span className="store-sheet-row-text">{member.title}</span>
                        <span className="store-sheet-row-meta">{member.role}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="store-sheet-sec" aria-label="Apps" data-testid="store-sheet-team-apps">
                <h4 className="store-sheet-sec-title">Apps</h4>
                {selection.team.apps.length === 0 ? (
                  <p className="store-sheet-desc">No apps saved to this team yet.</p>
                ) : (
                  <ul className="store-sheet-list">
                    {selection.team.apps.map((app) => (
                      <li key={app.id} className="store-sheet-row">
                        <span className="store-sheet-row-icon" aria-hidden="true">
                          <AppIcon icon={app.icon} size={16} />
                        </span>
                        <span className="store-sheet-row-text">{app.title}</span>
                        {app.running && <StatusInline status="running" />}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="store-sheet-sec" aria-label="Jobs" data-testid="store-sheet-team-jobs">
                <h4 className="store-sheet-sec-title">Jobs</h4>
                <div className="store-sheet-row">
                  <CalendarClock size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                  <span className="store-sheet-row-text">Scheduled jobs and crons are managed inside this team.</span>
                </div>
              </section>
            </>
          ) : selection?.kind === "template" && (selection.template.worker_names?.length ?? 0) > 0 ? (
            <section className="store-sheet-sec" aria-label="Members" data-testid="store-sheet-team-members">
              <h4 className="store-sheet-sec-title">Members</h4>
              <ul className="store-sheet-list">
                {(selection.template.worker_names ?? []).map((role) => (
                  <li key={role} className="store-sheet-row">
                    <Bot size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                    <span className="store-sheet-row-text">{role}</span>
                    <span className="store-sheet-row-meta">Role</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : selection?.kind === "template" ? (
            <section className="store-sheet-sec" aria-label="Apps">
              <h4 className="store-sheet-sec-title">Apps</h4>
              <div className="store-sheet-row">
                <AppWindow size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />
                <span className="store-sheet-row-text">Bundled apps install automatically when you start this template.</span>
              </div>
            </section>
          ) : null
        }
        versionSummary={
          selection?.kind === "template"
            ? `${selection.template.name} · v${selection.template.version}${selection.template.channel ? ` · ${selection.template.channel}` : ""}`
            : selection?.kind === "live"
              ? t("Team {id} · {workspace}", { id: selection.team.id, workspace: selection.team.workspaceName })
              : null
        }
      />
    </>
  );
}
