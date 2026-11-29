import { useEffect, useMemo, useState } from "react";
import { AppWindow, Square } from "lucide-react";
import {
  parseAppAlreadyRunningError,
  useTeamApps,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../../lib/workspaceApps";
import { AppIcon } from "../../Apps/appIcons";
import { BusyState } from "../../shared/BusyState";
import { Loader } from "../../shared/Loader";
import "./teamAppsView.css";

interface TeamAppCardModel {
  key: string;
  title: string;
  description: string | null;
  icon: string | null;
  slug: string | null;
  runningInstance: ActiveAppInstance | null;
  bundled: boolean;
  stopped?: boolean;
}

function buildTeamAppCards(
  teamId: string,
  active: readonly ActiveAppInstance[],
  saved: readonly SavedWorkspaceApp[],
): TeamAppCardModel[] {
  const activeBySlug = new Map<string, ActiveAppInstance>();
  const cards: TeamAppCardModel[] = [];
  const savedSlugs = new Set(saved.map((item) => item.slug));

  for (const instance of active) {
    if (instance.slug && savedSlugs.has(instance.slug)) {
      if (!activeBySlug.has(instance.slug)) activeBySlug.set(instance.slug, instance);
      continue;
    }
    cards.push({
      key: `active:${instance.app_id}`,
      title: instance.title,
      description: instance.description ?? null,
      icon: instance.icon ?? null,
      slug: instance.slug ?? null,
      runningInstance: instance,
      bundled: instance.bundled_by_team === teamId,
    });
  }

  for (const savedApp of saved) {
    const running = activeBySlug.get(savedApp.slug) ?? null;
    cards.push({
      key: `saved:${savedApp.slug}`,
      title: running?.title ?? savedApp.title,
      description: running?.description ?? savedApp.description ?? null,
      icon: running?.icon ?? savedApp.icon ?? null,
      slug: savedApp.slug,
      runningInstance: running,
      bundled: savedApp.bundled_by_team === teamId,
    });
  }

  return cards;
}

export interface TeamAppsViewProps {
  teamId?: string | null;
  workspaceId?: string;
  onOpenApp?: (workspaceId: string, appId: string) => void;
}

export function TeamAppsView({ teamId, workspaceId = "", onOpenApp }: TeamAppsViewProps) {
  const { active, saved, loading, loaded, error, refresh, launch, close } = useTeamApps(teamId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [stoppedSnapshots, setStoppedSnapshots] = useState<ReadonlyMap<string, TeamAppCardModel>>(() => new Map());

  useEffect(() => {
    setStoppedSnapshots(new Map());
  }, [teamId]);

  const baseCards = useMemo(
    () => (teamId ? buildTeamAppCards(teamId, active, saved) : []),
    [teamId, active, saved],
  );

  // Keep transiently stopped cards in-place so the grid does not jump under the cursor.
  const cards = useMemo(() => {
    if (stoppedSnapshots.size === 0) return baseCards;
    const byKey = new Map(baseCards.map((card) => [card.key, card]));
    const merged = baseCards.map((card) => {
      const stopped = stoppedSnapshots.get(card.key);
      if (stopped && card.runningInstance === null) {
        return { ...card, stopped: true };
      }
      return card;
    });
    for (const [key, snapshot] of stoppedSnapshots.entries()) {
      if (!byKey.has(key)) {
        merged.push(snapshot);
      }
    }
    return merged;
  }, [baseCards, stoppedSnapshots]);

  const openInstance = (instanceWorkspaceId: string, appId: string) => {
    const targetWorkspaceId = instanceWorkspaceId || workspaceId;
    if (onOpenApp) onOpenApp(targetWorkspaceId, appId);
    else workspaceAppsSelectionStore.openApp(targetWorkspaceId, appId);
  };

  const handleLaunch = async (slug: string, cardKey: string) => {
    if (!teamId || busyKey === slug) return;
    setBusyKey(slug);
    setActionError(null);
    try {
      const launched = await launch(slug, workspaceId || undefined);
      setStoppedSnapshots((prev) => {
        if (!prev.has(cardKey)) return prev;
        const next = new Map(prev);
        next.delete(cardKey);
        return next;
      });
      openInstance(launched.workspace_id, launched.app_id);
    } catch (err) {
      const conflict = parseAppAlreadyRunningError(err);
      if (conflict) {
        await refresh();
        openInstance(workspaceId, conflict.app_id);
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyKey((current) => (current === slug ? null : current));
    }
  };

  const handleStop = async (card: TeamAppCardModel) => {
    const appId = card.runningInstance?.app_id;
    if (!appId || busyKey !== null) return;
    const key = `stop:${card.key}`;
    setBusyKey(key);
    setActionError(null);
    try {
      await close(appId);
      setStoppedSnapshots((prev) => {
        const next = new Map(prev);
        next.set(card.key, { ...card, runningInstance: null, stopped: true });
        return next;
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey((current) => (current === key ? null : current));
    }
  };

  const visibleError = actionError ?? error;

  return (
    <section
      data-testid="team-apps-view"
      aria-label="Team apps"
      className="team-apps-view"
    >
      {visibleError && (
        <div role="alert" className="team-apps-error">
          <span>{visibleError}</span>
          {actionError && (
            <button
              type="button"
              className="team-app-card__btn"
              onClick={() => setActionError(null)}
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      {loading && !loaded ? (
        <Loader variant="region" label="Loading team apps" />
      ) : cards.length === 0 ? (
        <div data-testid="team-apps-empty" className="team-apps-empty">
          <AppWindow size={28} strokeWidth={1.5} aria-hidden="true" />
          <p className="team-apps-empty__title">No apps in this team yet</p>
          <p className="team-apps-empty__copy">
            Apps bundled with or saved to this team appear here so anyone on the team can launch or open them.
          </p>
        </div>
      ) : (
        <div data-testid="team-apps-grid" className="team-apps-grid">
          {cards.map((card) => {
            const isRunning = card.runningInstance !== null;
            const isStopped = !isRunning && card.stopped === true;
            const isLaunchBusy = Boolean(card.slug && busyKey === card.slug);
            const isStopBusy = busyKey === `stop:${card.key}`;
            return (
              <article
                key={card.key}
                data-testid="team-app-card"
                data-app-slug={card.slug ?? undefined}
                data-running={isRunning ? "true" : "false"}
                className="team-app-card"
              >
                <div className="team-app-card__head">
                  <span className="team-app-card__icon" aria-hidden="true">
                    <AppIcon icon={card.icon} size={18} />
                  </span>
                  <div className="team-app-card__title-wrap">
                    <div className="team-app-card__title-row">
                      <h3 className="team-app-card__title" title={card.title}>
                        {card.title}
                      </h3>
                      {isRunning ? (
                        <span className="team-app-card__status" data-testid="team-app-running">
                          <span className="team-app-card__status-dot" aria-hidden="true" />
                          <span>running</span>
                        </span>
                      ) : isStopped ? (
                        <span className="team-app-card__status" data-testid="team-app-stopped">
                          <span className="team-app-card__status-dot team-app-card__status-dot--stopped" aria-hidden="true" />
                          <span>stopped</span>
                        </span>
                      ) : null}
                    </div>
                    {card.description && (
                      <p className="team-app-card__description">{card.description}</p>
                    )}
                  </div>
                </div>

                <div className="team-app-card__footer">
                  <span className="team-app-card__meta" data-testid="team-app-meta">
                    {card.bundled ? "Bundled with team" : "Saved by team"}
                  </span>
                  <div className="team-app-card__actions">
                    {isRunning && card.runningInstance ? (
                      <>
                        <button
                          type="button"
                          className="team-app-card__stop-btn"
                          data-testid="team-app-stop"
                          aria-label={`Stop ${card.title}`}
                          title="Stop app"
                          disabled={busyKey !== null}
                          onClick={() => void handleStop(card)}
                        >
                          {isStopBusy ? (
                            <BusyState inline hideLabel phase="work" aria-hidden="true" />
                          ) : (
                            <Square size={13} strokeWidth={2} aria-hidden="true" />
                          )}
                        </button>
                        <button
                          type="button"
                          className="team-app-card__btn"
                          data-testid="team-app-open"
                          disabled={isStopBusy}
                          onClick={() => openInstance(card.runningInstance!.workspace_id, card.runningInstance!.app_id)}
                        >
                          Open
                        </button>
                        {card.slug && (
                          <button
                            type="button"
                            className="team-app-card__btn"
                            disabled={isLaunchBusy || isStopBusy}
                            onClick={() => void handleLaunch(card.slug!, card.key)}
                          >
                            New instance
                          </button>
                        )}
                      </>
                    ) : card.slug ? (
                      <button
                        type="button"
                        className="team-app-card__btn"
                        disabled={isLaunchBusy}
                        onClick={() => void handleLaunch(card.slug!, card.key)}
                      >
                        Launch
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
