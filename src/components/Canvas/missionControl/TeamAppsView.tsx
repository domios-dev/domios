import { useEffect, useMemo, useState } from "react";
import { t } from "../../../i18n";
import { AppWindow, Folder } from "lucide-react";
import {
  parseAppAlreadyRunningError,
  useTeamApps,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../../lib/workspaceApps";
import { AppIcon } from "../../Apps/appIcons";
import { HubCard } from "../../Extensions/HubCard";
import { HubDetailSheet, StoreSheetHostContext, type SheetAction } from "../../Extensions/HubDetailSheet";
import { appIconAccent } from "../../Extensions/storeModel";
import "../../Extensions/storeView.css";
import "../../Extensions/storeSheet.css";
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
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sheetHost, setSheetHost] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    setStoppedSnapshots(new Map());
    setSelectedKey(null);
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

  const selectedCard = useMemo(
    () => (selectedKey ? cards.find((card) => card.key === selectedKey) ?? null : null),
    [cards, selectedKey],
  );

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

  const sheetSecondaryActions: SheetAction[] = useMemo(() => {
    if (!selectedCard) return [];
    const actions: SheetAction[] = [];
    if (selectedCard.runningInstance) {
      actions.push({
        label: t("Stop"),
        testId: "team-app-sheet-stop",
        disabled: busyKey !== null,
        onClick: () => void handleStop(selectedCard),
      });
    }
    if (selectedCard.slug && selectedCard.runningInstance) {
      actions.push({
        label: t("New instance"),
        testId: "team-app-new-instance",
        disabled: busyKey !== null,
        onClick: () => void handleLaunch(selectedCard.slug!, selectedCard.key),
      });
    }
    return actions;
  }, [busyKey, selectedCard]);

  return (
    <section
      data-testid="team-apps-view"
      aria-label="Team apps"
      className="team-apps-view"
    >
      <StoreSheetHostContext.Provider value={sheetHost}>
        <div className="team-apps-scroll">
          {visibleError && (
            <div role="alert" className="team-apps-error">
              <span>{visibleError}</span>
              {actionError && (
                <button
                  type="button"
                  className="store-btn-sec"
                  onClick={() => setActionError(null)}
                >
                  Dismiss
                </button>
              )}
            </div>
          )}

          {loading && !loaded ? (
            <Loader variant="region" label={t("Loading team apps")} />
          ) : cards.length === 0 ? (
            <div data-testid="team-apps-empty" className="team-apps-empty">
              <AppWindow size={28} strokeWidth={1.5} aria-hidden="true" />
              <p className="team-apps-empty__title">No apps in this team yet</p>
              <p className="team-apps-empty__copy">
                Apps bundled with or saved to this team appear here so anyone on the team can launch or open them.
              </p>
            </div>
          ) : (
            <div data-testid="team-apps-grid" className="store-card-grid">
              {cards.map((card) => {
                const isRunning = card.runningInstance !== null;
                const isStopped = !isRunning && card.stopped === true;
                const isLaunchBusy = Boolean(card.slug && busyKey === card.slug);
                const isStopBusy = busyKey === `stop:${card.key}`;
                return (
                  <HubCard
                    key={card.key}
                    title={card.title}
                    description={card.description ?? ""}
                    icon={<AppIcon icon={card.icon} size={22} />}
                    iconAccent={appIconAccent(card.icon)}
                    status={isRunning ? "running" : isStopped ? "stopped" : null}
                    statusTestId={isRunning ? "team-app-running" : isStopped ? "team-app-stopped" : undefined}
                    selected={selectedKey === card.key}
                    onSelect={() => setSelectedKey(selectedKey === card.key ? null : card.key)}
                    dataAttributes={{
                      "data-testid": "team-app-card",
                      "data-app-slug": card.slug ?? undefined,
                      "data-running": isRunning ? "true" : "false",
                    }}
                    meta={
                      <span className="store-meta-text" data-testid="team-app-meta">
                        {card.bundled ? t("Bundled with team") : t("Saved by team")}
                      </span>
                    }
                    stopAction={
                      isRunning && card.runningInstance
                        ? {
                            ariaLabel: t("Stop {title}", { title: card.title }),
                            title: t("Stop app"),
                            testId: "team-app-stop",
                            busy: isStopBusy,
                            disabled: busyKey !== null,
                            onClick: () => void handleStop(card),
                          }
                        : null
                    }
                    action={
                      isRunning && card.runningInstance
                        ? {
                            label: t("Open"),
                            testId: "team-app-open",
                            disabled: isStopBusy,
                            onClick: () => openInstance(card.runningInstance!.workspace_id, card.runningInstance!.app_id),
                          }
                        : card.slug
                          ? {
                              label: t("Launch"),
                              testId: "team-app-launch",
                              disabled: isLaunchBusy,
                              onClick: () => void handleLaunch(card.slug!, card.key),
                            }
                          : null
                    }
                  />
                );
              })}
            </div>
          )}
        </div>

        <HubDetailSheet
          open={selectedCard !== null}
          title={selectedCard?.title ?? ""}
          icon={selectedCard ? <AppIcon icon={selectedCard.icon} size={28} /> : undefined}
          iconAccent={selectedCard ? appIconAccent(selectedCard.icon) : null}
          subtitle={
            selectedCard ? (
              <span className="store-meta-line">
                {selectedCard.bundled ? t("Bundled with team") : t("Saved by team")}
              </span>
            ) : null
          }
          status={selectedCard?.runningInstance ? "running" : selectedCard?.stopped ? "stopped" : null}
          onClose={() => setSelectedKey(null)}
          primaryAction={
            selectedCard?.runningInstance
              ? {
                  label: t("Open"),
                  testId: "team-app-sheet-open",
                  disabled: busyKey !== null,
                  onClick: () => openInstance(selectedCard.runningInstance!.workspace_id, selectedCard.runningInstance!.app_id),
                }
              : selectedCard?.slug
                ? {
                    label: t("Launch"),
                    testId: "team-app-sheet-launch",
                    disabled: busyKey !== null,
                    onClick: () => void handleLaunch(selectedCard.slug!, selectedCard.key),
                  }
                : null
          }
          secondaryActions={sheetSecondaryActions}
          description={selectedCard?.description}
          accessRows={
            selectedCard
              ? [
                  {
                    key: "files",
                    label: t("Uses its own files and the folder you share with it"),
                    icon: <Folder size={16} strokeWidth={1.75} className="store-sheet-row-icon" aria-hidden="true" />,
                  },
                ]
              : []
          }
          versionSummary={selectedCard?.slug ? t("Slug: {slug}", { slug: selectedCard.slug }) : null}
        />
      </StoreSheetHostContext.Provider>
      <div ref={setSheetHost} />
    </section>
  );
}
