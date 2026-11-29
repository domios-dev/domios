import { useEffect, useMemo, useRef, useState } from "react";
import { BookmarkPlus, Check, ChevronDown, RotateCw, X } from "lucide-react";
import {
  bindWorkspaceApp,
  closeWorkspaceApp,
  getLocalWorkspaceAppOrigin,
  peekLocalWorkspaceAppOrigin,
  reloadWorkspaceApp,
  saveWorkspaceApp,
  slugifyAppTitle,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { relayTarget } from "../../lib/webApi";
import { AppIcon, controllerTabLabel } from "./appIcons";
import { resolveWorkspaceAppIframeUrl } from "./workspaceAppBridgeModel";
import { useWorkspaceAppBridge } from "./useWorkspaceAppBridge";
import "./workspaceApps.css";

export interface WorkspaceAppAgentTab {
  id: string;
  title: string;
}

export interface WorkspaceAppViewProps {
  app: ActiveAppInstance;
  agentTabs: readonly WorkspaceAppAgentTab[];
  onClose?: () => void;
  onAppUpdated?: (next: ActiveAppInstance) => void;
}

export function WorkspaceAppView({
  app,
  agentTabs,
  onClose,
  onAppUpdated,
}: WorkspaceAppViewProps) {
  const [bindMenuOpen, setBindMenuOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveTitle, setSaveTitle] = useState(app.title);
  const [saveSlug, setSaveSlug] = useState(app.slug ?? slugifyAppTitle(app.title));
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const remotePeerId = relayTarget()?.id ?? null;
  const [localAppOrigin, setLocalAppOrigin] = useState<string | null>(() =>
    remotePeerId ? peekLocalWorkspaceAppOrigin() : null,
  );
  const [originError, setOriginError] = useState<string | null>(null);

  const bindAnchorRef = useRef<HTMLDivElement | null>(null);
  const saveAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!remotePeerId) {
      setOriginError(null);
      return;
    }
    const cached = peekLocalWorkspaceAppOrigin();
    if (cached) {
      setLocalAppOrigin(cached);
      setOriginError(null);
      return;
    }
    let cancelled = false;
    setOriginError(null);
    void getLocalWorkspaceAppOrigin()
      .then((origin) => {
        if (!cancelled) setLocalAppOrigin(origin);
      })
      .catch((err: unknown) => {
        if (!cancelled) setOriginError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [remotePeerId]);

  const tabTitles = useMemo(
    () => Object.fromEntries(agentTabs.map((tab) => [tab.id, tab.title])),
    [agentTabs],
  );
  const controllerLabel = controllerTabLabel(app, tabTitles);
  const resolvedUrls = useMemo(
    () => resolveWorkspaceAppIframeUrl(app, remotePeerId, localAppOrigin),
    [app, remotePeerId, localAppOrigin],
  );
  const bridgeApp = useMemo(
    () => (resolvedUrls ? { ...app, serve_url: resolvedUrls.serveUrl } : app),
    [app, resolvedUrls],
  );
  const { iframeRef, handleIframeLoad, notice } = useWorkspaceAppBridge(bridgeApp, controllerLabel);

  useEffect(() => {
    setSaveTitle(app.title);
    setSaveSlug(app.slug ?? slugifyAppTitle(app.title));
  }, [app.app_id, app.title, app.slug]);

  useEffect(() => {
    if (!bindMenuOpen && !saveOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (bindMenuOpen && bindAnchorRef.current && target && !bindAnchorRef.current.contains(target)) {
        setBindMenuOpen(false);
      }
      if (saveOpen && saveAnchorRef.current && target && !saveAnchorRef.current.contains(target)) {
        setSaveOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setBindMenuOpen(false);
        setSaveOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [bindMenuOpen, saveOpen]);

  const handleBind = async (controllerTabId: string | null) => {
    setBusyAction("bind");
    setActionError(null);
    setBindMenuOpen(false);
    try {
      const updated = await bindWorkspaceApp(app.app_id, controllerTabId);
      onAppUpdated?.(updated);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSave = async () => {
    setBusyAction("save");
    setActionError(null);
    try {
      const title = saveTitle.trim() || app.title;
      const slug = saveSlug.trim() || slugifyAppTitle(title);
      const updated = await saveWorkspaceApp(app.app_id, { title, slug });
      onAppUpdated?.(updated);
      setSaveOpen(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReload = async () => {
    setBusyAction("reload");
    setActionError(null);
    try {
      const updated = await reloadWorkspaceApp(app.app_id);
      onAppUpdated?.(updated);
      if (updated.revision === app.revision) {
        setReloadNonce((count) => count + 1);
      }
    } catch {
      setReloadNonce((count) => count + 1);
    } finally {
      setBusyAction(null);
    }
  };

  const handleClose = async () => {
    setBusyAction("close");
    setActionError(null);
    try {
      await closeWorkspaceApp(app.app_id);
      onClose?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      data-testid="workspace-app-view"
      data-app-id={app.app_id}
      className="workspace-app-view"
    >
      <header className="workspace-app-header">
        <div className="workspace-app-header-left">
          <AppIcon icon={app.icon} size={15} />
          <span className="workspace-app-header-title">{app.title}</span>
          {!app.saved && (
            <span className="workspace-app-badge is-ephemeral">
              Unsaved — will clear on close
            </span>
          )}
          {notice && (
            <span
              role="status"
              data-testid="workspace-app-bridge-notice"
              className={`workspace-app-notice${notice.kind === "warn" ? " is-warn" : ""}`}
            >
              {notice.text}
            </span>
          )}
          {actionError && (
            <span role="alert" className="workspace-app-notice is-warn">
              {actionError}
            </span>
          )}
        </div>

        <div className="workspace-app-header-right">
          <div ref={bindAnchorRef} className="workspace-app-popover-anchor">
            <button
              type="button"
              data-testid="workspace-app-bind-trigger"
              className="workspace-app-btn"
              aria-haspopup="menu"
              aria-expanded={bindMenuOpen}
              aria-label="Bind to agent"
              disabled={busyAction === "bind"}
              onClick={() => {
                setSaveOpen(false);
                setBindMenuOpen((open) => !open);
              }}
            >
              {controllerLabel && <span className="workspace-app-live-dot" aria-hidden="true" />}
              <span>{controllerLabel ? `Controlled by ${controllerLabel}` : "Owner only"}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {bindMenuOpen && (
              <div
                role="menu"
                aria-label="Bind app controller"
                className="workspace-app-popover"
              >
                {agentTabs.map((tab) => {
                  const selected = app.controller_tab_id === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="menuitem"
                      className={`workspace-app-menu-item${selected ? " is-selected" : ""}`}
                      onClick={() => void handleBind(tab.id)}
                    >
                      <span>{tab.title}</span>
                      {selected && <Check size={12} aria-hidden="true" />}
                    </button>
                  );
                })}
                <button
                  type="button"
                  role="menuitem"
                  className={`workspace-app-menu-item${app.controller_tab_id === null ? " is-selected" : ""}`}
                  onClick={() => void handleBind(null)}
                >
                  <span>Owner only (unbind)</span>
                  {app.controller_tab_id === null && <Check size={12} aria-hidden="true" />}
                </button>
              </div>
            )}
          </div>

          {!app.saved && (
            <div ref={saveAnchorRef} className="workspace-app-popover-anchor">
              <button
                type="button"
                data-testid="workspace-app-save-trigger"
                className="workspace-app-btn"
                aria-expanded={saveOpen}
                onClick={() => {
                  setBindMenuOpen(false);
                  setSaveOpen((open) => !open);
                }}
              >
                <BookmarkPlus size={12} aria-hidden="true" />
                <span>Save to Workspace</span>
              </button>
              {saveOpen && (
                <form
                  className="workspace-app-popover"
                  aria-label="Save app to workspace"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSave();
                  }}
                >
                  <input
                    type="text"
                    className="workspace-app-input"
                    aria-label="Save app title"
                    value={saveTitle}
                    onChange={(event) => setSaveTitle(event.target.value)}
                  />
                  <input
                    type="text"
                    className="workspace-app-input"
                    aria-label="Save app slug"
                    value={saveSlug}
                    onChange={(event) => setSaveSlug(event.target.value)}
                  />
                  <div className="workspace-app-card-actions">
                    <button
                      type="submit"
                      className="workspace-app-btn is-primary"
                      disabled={busyAction === "save"}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className="workspace-app-btn"
                      onClick={() => setSaveOpen(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          <button
            type="button"
            className="workspace-app-btn"
            aria-label="Reload app"
            disabled={busyAction === "reload"}
            onClick={() => void handleReload()}
          >
            <RotateCw size={12} aria-hidden="true" />
            <span>Reload</span>
          </button>

          <button
            type="button"
            className="workspace-app-btn is-danger"
            aria-label="Close app"
            disabled={busyAction === "close"}
            onClick={() => void handleClose()}
          >
            <X size={12} aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
      </header>

      <div className="workspace-app-iframe-wrap">
        {resolvedUrls ? (
          <iframe
            ref={iframeRef}
            key={`${app.app_id}:${remotePeerId ?? "self"}:${reloadNonce}`}
            src={resolvedUrls.iframeUrl}
            title={app.title}
            className="workspace-app-iframe"
            sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-pointer-lock allow-modals allow-popups allow-popups-to-escape-sandbox"
            allow="autoplay; fullscreen; pointer-lock"
            onLoad={handleIframeLoad}
          />
        ) : originError ? (
          <div role="alert" className="workspace-app-notice is-warn">
            {originError}
          </div>
        ) : (
          <div role="status" className="workspace-app-notice">
            Connecting to isolated app proxy…
          </div>
        )}
      </div>
    </div>
  );
}
