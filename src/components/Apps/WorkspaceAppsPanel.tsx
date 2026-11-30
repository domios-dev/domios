import { useState } from "react";
import { AppWindow, BookmarkPlus, ExternalLink, Play, RefreshCw, Trash2, X } from "lucide-react";
import { BackPill } from "../shared/BackPill";
import { Loader } from "../shared/Loader";
import {
  parseAppAlreadyRunningError,
  slugifyAppTitle,
  useWorkspaceApps,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { AppIcon, controllerTabLabel } from "./appIcons";
import { AppDragCard } from "./AppDragCard";
import "./workspaceApps.css";

export interface WorkspaceAppsPanelProps {
  workspaceId: string;
  workspaceName?: string;
  onClose?: () => void;
  onOpenApp?: (appId: string) => void;
  tabTitles?: Readonly<Record<string, string | undefined>>;
}

interface InlineSaveState {
  appId: string;
  title: string;
  slug: string;
}

export function WorkspaceAppsPanel({
  workspaceId,
  workspaceName,
  onClose,
  onOpenApp,
  tabTitles,
}: WorkspaceAppsPanelProps) {
  const { active, saved, loading, loaded, error, refresh, launch, save, close, deleteSaved } =
    useWorkspaceApps(workspaceId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState<InlineSaveState | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);

  const openRunningApp = (appId: string) => {
    if (onOpenApp) onOpenApp(appId);
    else workspaceAppsSelectionStore.openApp(workspaceId, appId);
  };

  const handleSaveSubmit = async (app: ActiveAppInstance) => {
    if (!savingForm) return;
    setBusyKey(`save:${app.app_id}`);
    setActionError(null);
    try {
      const title = savingForm.title.trim() || app.title;
      const slug = savingForm.slug.trim() || slugifyAppTitle(title);
      await save(app.app_id, { title, slug });
      setSavingForm(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleCloseApp = async (app: ActiveAppInstance) => {
    setBusyKey(`close:${app.app_id}`);
    setActionError(null);
    try {
      await close(app.app_id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleLaunchSaved = async (savedApp: SavedWorkspaceApp) => {
    setBusyKey(`launch:${savedApp.slug}`);
    setActionError(null);
    try {
      const launched = await launch(savedApp.slug);
      openRunningApp(launched.app_id);
    } catch (err) {
      const conflict = parseAppAlreadyRunningError(err);
      if (conflict) {
        await refresh();
        openRunningApp(conflict.app_id);
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmDelete = async (slug: string) => {
    setBusyKey(`delete:${slug}`);
    setActionError(null);
    try {
      await deleteSaved(slug);
      setConfirmDeleteSlug(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const visibleError = actionError ?? error;

  return (
    <section
      data-testid="workspace-apps-panel"
      aria-label={workspaceName ? `Apps for ${workspaceName}` : "Workspace Apps"}
      className="workspace-apps-panel"
    >
      <header className="workspace-apps-panel-header">
        <div className="workspace-apps-panel-title-group">
          {onClose && <BackPill ariaLabel="Close Apps panel" onBack={onClose} />}
          <AppWindow size={16} strokeWidth={1.65} aria-hidden="true" />
          <h2 className="workspace-apps-panel-title">Apps</h2>
          {workspaceName && <span className="workspace-apps-panel-subtitle">{workspaceName}</span>}
        </div>
        <button
          type="button"
          className="workspace-app-btn"
          aria-label="Refresh workspace apps"
          disabled={loading}
          onClick={() => void refresh()}
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </header>

      <div className="workspace-apps-panel-body">
        {visibleError && (
          <div role="alert" className="workspace-apps-error-banner">
            <span>{visibleError}</span>
            <button
              type="button"
              className="workspace-app-btn"
              onClick={() => setActionError(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {loading && !loaded ? (
          <Loader variant="region" label="Loading workspace apps" />
        ) : active.length === 0 && saved.length === 0 ? (
          <div data-testid="workspace-apps-empty" className="workspace-apps-empty">
            <AppWindow size={28} strokeWidth={1.5} aria-hidden="true" />
            <p className="workspace-apps-empty-title">No apps in this workspace yet</p>
            <p className="workspace-apps-empty-copy">
              Agents can create ephemeral or saved Just-in-Time apps right in this workspace.
              Running apps appear here and in the sidebar so you can inspect, bind, or save them.
            </p>
          </div>
        ) : (
          <>
            {active.length > 0 && (
              <section className="workspace-apps-section" aria-label="Running Apps">
                <h3 className="workspace-apps-section-heading">Running Apps ({active.length})</h3>
                <div className="workspace-apps-grid">
                  {active.map((app) => {
                    const boundLabel = controllerTabLabel(app, tabTitles);
                    const isSaving = savingForm?.appId === app.app_id;
                    return (
                      <AppDragCard
                        key={app.app_id}
                        source={{ kind: "running", app }} workspaceId={workspaceId} onError={setActionError}
                        testId={`running-app-card-${app.app_id}`}
                      >
                        <div className="workspace-app-card-head">
                          <div className="workspace-app-card-identity">
                            <span className="workspace-app-card-icon">
                              <AppIcon icon={app.icon} size={15} />
                            </span>
                            <h4 className="workspace-app-card-title">{app.title}</h4>
                          </div>
                          <span className={`workspace-app-badge${app.saved ? "" : " is-ephemeral"}`}>
                            {app.saved ? "Saved" : "Ephemeral"}
                          </span>
                        </div>

                        {app.description && (
                          <p className="workspace-app-card-desc">{app.description}</p>
                        )}

                        <div className="workspace-app-card-meta">
                          <span className={`workspace-app-badge${boundLabel ? " is-accent" : ""}`}>
                            {boundLabel && <span className="workspace-app-live-dot" aria-hidden="true" />}
                            <span>{boundLabel ? `Controlled by ${boundLabel}` : "Owner only"}</span>
                          </span>
                        </div>

                        {isSaving && savingForm && (
                          <form
                            className="workspace-app-inline-form"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void handleSaveSubmit(app);
                            }}
                          >
                            <input
                              type="text"
                              className="workspace-app-input"
                              aria-label="App title"
                              value={savingForm.title}
                              onChange={(event) =>
                                setSavingForm({ ...savingForm, title: event.target.value })
                              }
                            />
                            <input
                              type="text"
                              className="workspace-app-input"
                              aria-label="App slug"
                              value={savingForm.slug}
                              onChange={(event) =>
                                setSavingForm({ ...savingForm, slug: event.target.value })
                              }
                            />
                            <div className="workspace-app-card-actions">
                              <button
                                type="submit"
                                className="workspace-app-btn is-primary"
                                disabled={busyKey === `save:${app.app_id}`}
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                className="workspace-app-btn"
                                onClick={() => setSavingForm(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          </form>
                        )}

                        <div className="workspace-app-card-actions">
                          <button
                            type="button"
                            className="workspace-app-btn is-primary"
                            onClick={() => openRunningApp(app.app_id)}
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                            <span>Open</span>
                          </button>
                          {!app.saved && !isSaving && (
                            <button
                              type="button"
                              className="workspace-app-btn"
                              onClick={() =>
                                setSavingForm({
                                  appId: app.app_id,
                                  title: app.title,
                                  slug: app.slug ?? slugifyAppTitle(app.title),
                                })
                              }
                            >
                              <BookmarkPlus size={12} aria-hidden="true" />
                              <span>Save</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="workspace-app-btn is-danger"
                            disabled={busyKey === `close:${app.app_id}`}
                            onClick={() => void handleCloseApp(app)}
                          >
                            <X size={12} aria-hidden="true" />
                            <span>Close</span>
                          </button>
                        </div>
                      </AppDragCard>
                    );
                  })}
                </div>
              </section>
            )}

            {saved.length > 0 && (
              <section className="workspace-apps-section" aria-label="Saved Workspace Apps">
                <h3 className="workspace-apps-section-heading">
                  Saved Workspace Apps ({saved.length})
                </h3>
                <div className="workspace-apps-grid">
                  {saved.map((savedApp) => {
                    const runningInstances = active.filter((item) => item.slug === savedApp.slug);
                    const runningInstance = runningInstances[0];
                    const runningController = runningInstance
                      ? controllerTabLabel(runningInstance, tabTitles)
                      : null;
                    const confirmingDelete = confirmDeleteSlug === savedApp.slug;
                    return (
                      <AppDragCard
                        key={savedApp.id}
                        source={runningInstance ? { kind: "running", app: runningInstance } : { kind: "saved", app: savedApp }}
                        workspaceId={workspaceId} onError={setActionError} testId={`saved-app-card-${savedApp.slug}`}
                      >
                        <div className="workspace-app-card-head">
                          <div className="workspace-app-card-identity">
                            <span className="workspace-app-card-icon">
                              <AppIcon icon={savedApp.icon} size={15} />
                            </span>
                            <h4 className="workspace-app-card-title">{savedApp.title}</h4>
                          </div>
                          <span className="workspace-app-badge">
                            {savedApp.source.kind === "dir" ? "Static App" : "Local Server"}
                          </span>
                        </div>

                        {savedApp.description && (
                          <p className="workspace-app-card-desc">{savedApp.description}</p>
                        )}

                        {runningInstance && (
                          <div className="workspace-app-card-meta">
                            <span className="workspace-app-badge is-accent">
                              <span className="workspace-app-live-dot" aria-hidden="true" />
                              <span>
                                {runningInstances.length > 1
                                  ? `${runningInstances.length} running`
                                  : runningController
                                    ? `Running · Bound to ${runningController}`
                                    : "Running · Owner only"}
                              </span>
                            </span>
                          </div>
                        )}

                        {confirmingDelete ? (
                          <div className="workspace-app-inline-form">
                            <span className="workspace-app-card-desc">
                              Delete {savedApp.title}?
                            </span>
                            <div className="workspace-app-card-actions">
                              <button
                                type="button"
                                className="workspace-app-btn is-danger"
                                disabled={busyKey === `delete:${savedApp.slug}`}
                                onClick={() => void handleConfirmDelete(savedApp.slug)}
                              >
                                Confirm delete
                              </button>
                              <button
                                type="button"
                                className="workspace-app-btn"
                                onClick={() => setConfirmDeleteSlug(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="workspace-app-card-actions">
                            {runningInstance && (
                              <button
                                type="button"
                                className="workspace-app-btn"
                                onClick={() => openRunningApp(runningInstance.app_id)}
                              >
                                <ExternalLink size={12} aria-hidden="true" />
                                <span>Open</span>
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`saved-app-launch-${savedApp.slug}`}
                              className="workspace-app-btn is-primary"
                              disabled={busyKey === `launch:${savedApp.slug}`}
                              onClick={() => void handleLaunchSaved(savedApp)}
                            >
                              <Play size={12} aria-hidden="true" />
                              <span>{runningInstance ? "New instance" : "Launch"}</span>
                            </button>
                            <button
                              type="button"
                              className="workspace-app-btn is-danger"
                              onClick={() => setConfirmDeleteSlug(savedApp.slug)}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                              <span>Delete</span>
                            </button>
                          </div>
                        )}
                      </AppDragCard>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </section>
  );
}
