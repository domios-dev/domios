use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde_json::{json, Value};

use super::app_server::{start_app_server, AppServerHandle, MeshStateSlot};
use super::store;
use super::types::{
    ActiveAppInstance, BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest,
    SaveWorkspaceAppRequest, SaveWorkspaceAppResponse, SavedWorkspaceApp,
    SetWorkspaceAppHandlesRequest, WorkspaceAppError, WorkspaceAppSource,
    WorkspaceAppStateResponse, WorkspaceAppsSnapshot, WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    is_path_within, normalize_description, normalize_icon, normalize_title, validate_entry,
    validate_local_url, validate_open_handles, validate_path_segment, validate_post_handle,
    validate_slug,
};
use crate::service::ServiceContext;
use crate::MeshStateHandle;

struct ActiveEntry {
    instance: ActiveAppInstance,
    ephemeral_dir: Option<PathBuf>,
}

#[derive(Default)]
struct RegistryInner {
    active: HashMap<String, ActiveEntry>,
    order: Vec<String>,
}

#[derive(Default)]
pub struct WorkspaceAppsRegistry {
    inner: Arc<Mutex<RegistryInner>>,
    server: Mutex<Option<AppServerHandle>>,
    mesh: MeshStateSlot,
}

struct CallerContext {
    workspace_id: String,
    tab_title: Option<String>,
    tab_cwd: Option<String>,
    workspace_cwd: Option<String>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn new_app_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("app_{}", &hex[..8])
}

fn clean_display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

fn emit_apps_changed(svc: &ServiceContext, workspace_id: &str) {
    svc.ui.emit(
        "workspace-apps-changed",
        json!({ "workspace_id": workspace_id }),
    );
}

fn emit_app_message(
    svc: &ServiceContext,
    app_id: &str,
    workspace_id: &str,
    handle: Option<&str>,
    sender_tab_id: Option<&str>,
    sender_tab_title: Option<&str>,
    payload: Value,
) {
    svc.ui.emit(
        "workspace-app-message",
        json!({
            "app_id": app_id,
            "workspace_id": workspace_id,
            "handle": handle,
            "sender_tab_id": sender_tab_id,
            "sender_tab_title": sender_tab_title,
            "payload": payload,
        }),
    );
}

fn emit_app_state(svc: &ServiceContext, app_id: &str, workspace_id: &str, state: &Option<Value>) {
    svc.ui.emit(
        "workspace-app-state",
        json!({
            "app_id": app_id,
            "workspace_id": workspace_id,
            "state": state,
        }),
    );
}

fn forbidden_ports(svc: &ServiceContext, api_port: u16) -> Vec<u16> {
    let mut ports = Vec::with_capacity(2);
    if api_port > 0 {
        ports.push(api_port);
    }
    if let Some(cfg) = svc.try_ext::<crate::config::ConfigState>() {
        let configured = cfg.lock().api.port;
        if configured > 0 && !ports.contains(&configured) {
            ports.push(configured);
        }
    }
    ports
}

fn refresh_controller_title(svc: &ServiceContext, instance: &mut ActiveAppInstance) {
    if let Some(tab_id) = instance.controller_tab_id.as_deref() {
        let live_title = svc.mux.read().get_tab(tab_id).map(|tab| tab.title.clone());
        if let Some(title) = live_title {
            instance.controller_tab_title = Some(title);
        }
    }
}

fn resolve_caller_context(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    requested_workspace_id: Option<&str>,
) -> Result<CallerContext, WorkspaceAppError> {
    let mux = svc.mux.read();
    if let Some(tab_id) = caller_tab_id {
        let tab = mux
            .get_tab(tab_id)
            .ok_or_else(|| WorkspaceAppError::Forbidden("Caller tab is no longer active".into()))?;
        let tab_ws = mux.find_workspace_for_tab(tab_id).ok_or_else(|| {
            WorkspaceAppError::Forbidden("Caller tab has no live workspace".into())
        })?;
        if let Some(req_ws) = requested_workspace_id {
            if req_ws != tab_ws {
                return Err(WorkspaceAppError::Forbidden(
                    "Agent tabs cannot access apps in another workspace".into(),
                ));
            }
        }
        let workspace_cwd = mux.get_workspace(&tab_ws).and_then(|ws| ws.cwd.clone());
        Ok(CallerContext {
            workspace_id: tab_ws,
            tab_title: Some(tab.title.clone()),
            tab_cwd: tab.cwd.clone(),
            workspace_cwd,
        })
    } else {
        let workspace_id = if let Some(req_ws) = requested_workspace_id {
            validate_path_segment(req_ws, "workspace_id")?;
            let ws = mux.get_workspace(req_ws).ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("Workspace '{req_ws}' not found"))
            })?;
            ws.id.clone()
        } else if let Some(active) = mux.get_active_workspace() {
            active.id.clone()
        } else if let Some(first) = mux.list_workspaces().first() {
            first.id.clone()
        } else {
            return Err(WorkspaceAppError::BadRequest(
                "workspace_id is required when no workspace exists".into(),
            ));
        };
        let workspace_cwd = mux
            .get_workspace(&workspace_id)
            .and_then(|ws| ws.cwd.clone());
        Ok(CallerContext {
            workspace_id,
            tab_title: None,
            tab_cwd: None,
            workspace_cwd,
        })
    }
}

fn controlled_by_another_tab(
    svc: &ServiceContext,
    instance: &ActiveAppInstance,
) -> WorkspaceAppError {
    let live_title = instance
        .controller_tab_id
        .as_deref()
        .and_then(|tab_id| svc.mux.read().get_tab(tab_id).map(|t| t.title.clone()))
        .or_else(|| instance.controller_tab_title.clone());
    WorkspaceAppError::ControlledByAnotherTab {
        controller_tab_id: instance.controller_tab_id.clone(),
        controller_tab_title: live_title,
    }
}

fn check_controller(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    instance: &ActiveAppInstance,
) -> Result<(), WorkspaceAppError> {
    let Some(caller) = caller_tab_id else {
        return Ok(());
    };
    if instance.controller_tab_id.as_deref() == Some(caller) {
        return Ok(());
    }
    Err(controlled_by_another_tab(svc, instance))
}

impl WorkspaceAppsRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn server_port(&self) -> Option<u16> {
        self.server.lock().as_ref().map(AppServerHandle::port)
    }

    pub fn ensure_server_origin(
        &self,
        svc: &ServiceContext,
        mesh: Option<MeshStateHandle>,
    ) -> Result<String, WorkspaceAppError> {
        if let Some(handle) = mesh {
            *self.mesh.lock() = Some(handle);
        }
        let port = self.ensure_server_port(svc)?;
        Ok(format!("http://127.0.0.1:{port}"))
    }

    pub fn resolve_content_source(&self, app_id: &str) -> Option<WorkspaceAppSource> {
        let guard = self.inner.lock();
        guard
            .active
            .get(app_id)
            .map(|entry| entry.instance.source.clone())
    }

    pub fn forbidden_ports(&self, svc: &ServiceContext, api_port: u16) -> Vec<u16> {
        forbidden_ports(svc, api_port)
    }

    fn ensure_server_port(&self, svc: &ServiceContext) -> Result<u16, WorkspaceAppError> {
        {
            let mut mesh_slot = self.mesh.lock();
            if mesh_slot.is_none() {
                *mesh_slot = svc.try_ext::<MeshStateHandle>().cloned();
            }
        }
        let mut slot = self.server.lock();
        if let Some(handle) = slot.as_ref() {
            return Ok(handle.port());
        }
        let inner = Arc::clone(&self.inner);
        let lookup = Arc::new(move |app_id: &str| {
            let guard = inner.lock();
            let entry = guard.active.get(app_id)?;
            match &entry.instance.source {
                WorkspaceAppSource::Dir { path, entry } => {
                    Some((PathBuf::from(path), entry.clone()))
                }
                WorkspaceAppSource::Url { .. } => None,
            }
        });
        let handle = start_app_server(&svc.rt, lookup, Arc::clone(&self.mesh))?;
        let port = handle.port();
        *slot = Some(handle);
        Ok(port)
    }

    pub fn list(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        workspace_id: Option<&str>,
    ) -> Result<WorkspaceAppsSnapshot, WorkspaceAppError> {
        let filter_ws = if let Some(ws) = workspace_id {
            validate_path_segment(ws, "workspace_id")?;
            if let Some(tab_id) = caller_tab_id {
                let caller_ws = svc.mux.read().find_workspace_for_tab(tab_id);
                if caller_ws.as_deref() != Some(ws) {
                    return Err(WorkspaceAppError::Forbidden(
                        "Agent tabs cannot list apps in another workspace".into(),
                    ));
                }
            }
            Some(ws.to_string())
        } else if let Some(tab_id) = caller_tab_id {
            svc.mux.read().find_workspace_for_tab(tab_id)
        } else {
            None
        };

        let mut active = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .filter(|entry| {
                    filter_ws
                        .as_deref()
                        .is_none_or(|ws| entry.instance.workspace_id == ws)
                })
                .map(|entry| entry.instance.clone())
                .collect::<Vec<_>>()
        };
        for instance in &mut active {
            refresh_controller_title(svc, instance);
        }
        let saved = store::list_saved_apps(&svc.agent_pad_data_dir, filter_ws.as_deref());
        Ok(WorkspaceAppsSnapshot { active, saved })
    }

    pub fn open(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: OpenWorkspaceAppRequest,
        api_port: u16,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let caller_ctx = resolve_caller_context(svc, caller_tab_id, req.workspace_id.as_deref())?;
        let title = normalize_title(req.title)?;
        let description = normalize_description(req.description)?;
        let icon = normalize_icon(req.icon)?;
        let open_handles = match req.open_handles {
            Some(handles) => validate_open_handles(&handles)?,
            None => Vec::new(),
        };

        if req.source.is_some() && (req.dir.is_some() || req.url.is_some()) {
            return Err(WorkspaceAppError::BadRequest(
                "Specify either 'source' or 'dir'/'url', not both".into(),
            ));
        }
        if req.dir.is_some() && req.url.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "Specify either 'dir' or 'url', not both".into(),
            ));
        }

        let app_id = new_app_id();
        let data_dir = &svc.agent_pad_data_dir;

        let entry_override = req.entry;
        let requested_source = match req.source {
            Some(source) => Some(source),
            None => match (req.dir, req.url) {
                (Some(path), None) => Some(WorkspaceAppSource::Dir {
                    path,
                    entry: entry_override
                        .clone()
                        .unwrap_or_else(|| "index.html".to_string()),
                }),
                (None, Some(url)) => Some(WorkspaceAppSource::Url { url }),
                (None, None) => None,
                (Some(_), Some(_)) => unreachable!(),
            },
        };

        let (source, serve_url, ephemeral_dir) = match requested_source {
            Some(WorkspaceAppSource::Url { url }) => {
                let forbidden = forbidden_ports(svc, api_port);
                let validated = validate_local_url(&url, &forbidden)?;
                (
                    WorkspaceAppSource::Url {
                        url: validated.clone(),
                    },
                    validated,
                    None,
                )
            }
            Some(WorkspaceAppSource::Dir { path, entry }) => {
                let entry = validate_entry(&entry)?;
                let dir_path = PathBuf::from(&path);
                if !dir_path.is_dir() {
                    return Err(WorkspaceAppError::BadRequest(
                        "App directory does not exist or is not a directory".into(),
                    ));
                }
                let canonical_dir = dir_path.canonicalize().map_err(|e| {
                    WorkspaceAppError::BadRequest(format!("App directory is unreadable: {e}"))
                })?;
                let is_ephemeral = store::is_ephemeral_app_dir(data_dir, &canonical_dir);
                if let Some(tab_id) = caller_tab_id {
                    self.authorize_agent_dir(
                        data_dir,
                        tab_id,
                        &caller_ctx,
                        &canonical_dir,
                        is_ephemeral,
                    )?;
                }
                let port = self.ensure_server_port(svc)?;
                let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/{entry}");
                (
                    WorkspaceAppSource::Dir {
                        path: clean_display_path(&canonical_dir),
                        entry,
                    },
                    serve_url,
                    is_ephemeral.then_some(canonical_dir),
                )
            }
            None => {
                let entry = validate_entry(entry_override.as_deref().unwrap_or("index.html"))?;
                let ephemeral = store::allocate_ephemeral_dir(data_dir, &app_id)?;
                if let Some(html) = req.html {
                    let target = ephemeral.join(&entry);
                    if let Some(parent) = target.parent() {
                        fs::create_dir_all(parent).map_err(|e| {
                            store::cleanup_ephemeral_dir(data_dir, &ephemeral);
                            WorkspaceAppError::Internal(format!("create app entry parent: {e}"))
                        })?;
                    }
                    fs::write(&target, html).map_err(|e| {
                        store::cleanup_ephemeral_dir(data_dir, &ephemeral);
                        WorkspaceAppError::Internal(format!("write initial app HTML: {e}"))
                    })?;
                }
                let port = self.ensure_server_port(svc).inspect_err(|_| {
                    store::cleanup_ephemeral_dir(data_dir, &ephemeral);
                })?;
                let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/{entry}");
                let canonical = ephemeral
                    .canonicalize()
                    .unwrap_or_else(|_| ephemeral.clone());
                (
                    WorkspaceAppSource::Dir {
                        path: clean_display_path(&canonical),
                        entry,
                    },
                    serve_url,
                    Some(canonical),
                )
            }
        };

        let instance = ActiveAppInstance {
            app_id: app_id.clone(),
            slug: None,
            workspace_id: caller_ctx.workspace_id.clone(),
            title,
            description,
            icon,
            open_handles,
            saved: false,
            source,
            serve_url,
            controller_tab_id: caller_tab_id.map(str::to_owned),
            controller_tab_title: caller_ctx.tab_title,
            revision: 1,
            state: None,
            created_at: now_epoch_ms(),
        };

        {
            let mut guard = self.inner.lock();
            guard.order.push(app_id.clone());
            guard.active.insert(
                app_id,
                ActiveEntry {
                    instance: instance.clone(),
                    ephemeral_dir,
                },
            );
        }

        emit_apps_changed(svc, &caller_ctx.workspace_id);
        Ok(instance)
    }

    fn authorize_agent_dir(
        &self,
        data_dir: &Path,
        tab_id: &str,
        caller_ctx: &CallerContext,
        canonical_dir: &Path,
        is_ephemeral: bool,
    ) -> Result<(), WorkspaceAppError> {
        if is_ephemeral {
            let guard = self.inner.lock();
            let owned_by_other = guard.active.values().any(|entry| {
                entry.ephemeral_dir.as_deref() == Some(canonical_dir)
                    && entry.instance.controller_tab_id.as_deref() != Some(tab_id)
            });
            if owned_by_other {
                return Err(WorkspaceAppError::Forbidden(
                    "Ephemeral app directory belongs to another tab".into(),
                ));
            }
            return Ok(());
        }

        let in_workspace = caller_ctx
            .workspace_cwd
            .as_deref()
            .is_some_and(|root| is_path_within(canonical_dir, Path::new(root)));
        let in_tab_cwd = caller_ctx
            .tab_cwd
            .as_deref()
            .is_some_and(|root| is_path_within(canonical_dir, Path::new(root)));
        let in_agent_pad = crate::service::agent_pad::AgentPad::open(data_dir, tab_id)
            .ok()
            .is_some_and(|pad| is_path_within(canonical_dir, pad.path()));

        if !in_workspace && !in_tab_cwd && !in_agent_pad {
            return Err(WorkspaceAppError::Forbidden(
                "App directory must be inside the caller's workspace or AgentPad".into(),
            ));
        }
        Ok(())
    }

    pub fn launch(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: LaunchWorkspaceAppRequest,
        api_port: u16,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        let caller_ctx = resolve_caller_context(svc, caller_tab_id, req.workspace_id.as_deref())?;
        let saved =
            store::load_saved_app(&svc.agent_pad_data_dir, &caller_ctx.workspace_id, &req.slug)?;

        let app_id = new_app_id();
        let (source, serve_url) = match saved.source {
            WorkspaceAppSource::Dir { path, entry } => {
                let entry = validate_entry(&entry)?;
                let dir_path = PathBuf::from(&path);
                if !dir_path.is_dir() {
                    return Err(WorkspaceAppError::NotFound(
                        "Saved app directory is missing on disk".into(),
                    ));
                }
                let port = self.ensure_server_port(svc)?;
                let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/{entry}");
                (WorkspaceAppSource::Dir { path, entry }, serve_url)
            }
            WorkspaceAppSource::Url { url } => {
                let forbidden = forbidden_ports(svc, api_port);
                let validated = validate_local_url(&url, &forbidden)?;
                (
                    WorkspaceAppSource::Url {
                        url: validated.clone(),
                    },
                    validated,
                )
            }
        };

        let instance = ActiveAppInstance {
            app_id: app_id.clone(),
            slug: Some(saved.slug),
            workspace_id: caller_ctx.workspace_id.clone(),
            title: saved.title,
            description: saved.description,
            icon: saved.icon,
            open_handles: saved.open_handles,
            saved: true,
            source,
            serve_url,
            controller_tab_id: caller_tab_id.map(str::to_owned),
            controller_tab_title: caller_ctx.tab_title,
            revision: 1,
            state: None,
            created_at: now_epoch_ms(),
        };

        {
            let mut guard = self.inner.lock();
            guard.order.push(app_id.clone());
            guard.active.insert(
                app_id,
                ActiveEntry {
                    instance: instance.clone(),
                    ephemeral_dir: None,
                },
            );
        }

        emit_apps_changed(svc, &caller_ctx.workspace_id);
        Ok(instance)
    }

    pub fn save(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: SaveWorkspaceAppRequest,
    ) -> Result<SaveWorkspaceAppResponse, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
                .instance
                .clone()
        };

        check_controller(svc, caller_tab_id, &current)?;

        let title = match req.title {
            Some(title) => normalize_title(Some(title))?,
            None => current.title.clone(),
        };
        let description = match req.description {
            Some(desc) => normalize_description(Some(desc))?,
            None => current.description.clone(),
        };
        let icon = match req.icon {
            Some(icon) => normalize_icon(Some(icon))?,
            None => current.icon.clone(),
        };
        let open_handles = match req.open_handles {
            Some(handles) => validate_open_handles(&handles)?,
            None => current.open_handles.clone(),
        };

        let now = now_epoch_ms();
        let existing_created =
            store::load_saved_app(&svc.agent_pad_data_dir, &current.workspace_id, &req.slug)
                .ok()
                .map(|app| (app.id, app.created_at));
        let (saved_id, created_at) =
            existing_created.unwrap_or_else(|| (current.app_id.clone(), current.created_at));

        let base_manifest = SavedWorkspaceApp {
            id: saved_id,
            slug: req.slug.clone(),
            workspace_id: current.workspace_id.clone(),
            title: title.clone(),
            description: description.clone(),
            icon: icon.clone(),
            open_handles: open_handles.clone(),
            source: current.source.clone(),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at,
            updated_at: now,
        };

        let saved_app = match &current.source {
            WorkspaceAppSource::Dir { path, entry } => {
                let (_, saved) = store::save_dir_app(
                    &svc.agent_pad_data_dir,
                    Path::new(path),
                    entry,
                    base_manifest,
                )?;
                saved
            }
            WorkspaceAppSource::Url { .. } => {
                store::save_url_app(&svc.agent_pad_data_dir, base_manifest)?
            }
        };

        let (mut updated_instance, old_ephemeral) = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.saved = true;
            entry.instance.slug = Some(req.slug);
            entry.instance.title = title;
            entry.instance.description = description;
            entry.instance.icon = icon;
            entry.instance.open_handles = open_handles;
            entry.instance.source = saved_app.source.clone();
            entry.instance.revision = entry.instance.revision.saturating_add(1);
            let old_ephemeral = entry.ephemeral_dir.take();
            (entry.instance.clone(), old_ephemeral)
        };

        if let Some(old_dir) = old_ephemeral {
            store::cleanup_ephemeral_dir(&svc.agent_pad_data_dir, &old_dir);
        }
        refresh_controller_title(svc, &mut updated_instance);
        emit_apps_changed(svc, &updated_instance.workspace_id);

        Ok(SaveWorkspaceAppResponse {
            instance: updated_instance,
            saved_app,
        })
    }

    pub fn bind(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: BindWorkspaceAppRequest,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        if caller_tab_id.is_some() {
            return Err(WorkspaceAppError::OwnerOnly(
                "Only the owner UI may bind or unbind workspace app control".into(),
            ));
        }

        let workspace_id = {
            let guard = self.inner.lock();
            let entry = guard
                .active
                .get(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.workspace_id.clone()
        };

        let (resolved_tab_id, resolved_title) = if let Some(target_tab) = req.controller_tab_id {
            let mux = svc.mux.read();
            let resolved = mux.resolve_tab_id(&target_tab).ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("Tab '{target_tab}' not found"))
            })?;
            let tab = mux.get_tab(&resolved).ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("Tab '{target_tab}' not found"))
            })?;
            let tab_ws = mux.find_workspace_for_tab(&resolved);
            if tab_ws.as_deref() != Some(workspace_id.as_str()) {
                return Err(WorkspaceAppError::Forbidden(
                    "Target controller tab must belong to the app's workspace".into(),
                ));
            }
            (Some(resolved), Some(tab.title.clone()))
        } else {
            (None, None)
        };

        let updated = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.controller_tab_id = resolved_tab_id;
            entry.instance.controller_tab_title = resolved_title;
            entry.instance.clone()
        };

        emit_apps_changed(svc, &updated.workspace_id);
        Ok(updated)
    }

    pub fn set_handles(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: SetWorkspaceAppHandlesRequest,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        check_controller(svc, caller_tab_id, &current)?;
        let open_handles = validate_open_handles(&req.open_handles)?;

        let mut updated = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.open_handles = open_handles;
            entry.instance.clone()
        };
        refresh_controller_title(svc, &mut updated);
        emit_apps_changed(svc, &updated.workspace_id);
        Ok(updated)
    }

    pub fn post_message(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        handle: Option<&str>,
        payload: Value,
    ) -> Result<String, WorkspaceAppError> {
        let instance = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };

        let is_owner_or_controller =
            caller_tab_id.is_none() || instance.controller_tab_id.as_deref() == caller_tab_id;

        let sender_tab_title = if let Some(tab_id) = caller_tab_id {
            let mux = svc.mux.read();
            let tab = mux.get_tab(tab_id);
            if !is_owner_or_controller {
                if tab.is_none() {
                    return Err(WorkspaceAppError::Forbidden(
                        "Caller tab is no longer active".into(),
                    ));
                }
                let tab_ws = mux.find_workspace_for_tab(tab_id);
                if tab_ws.as_deref() != Some(instance.workspace_id.as_str()) {
                    return Err(WorkspaceAppError::Forbidden(
                        "Agent tabs cannot post to apps in another workspace".into(),
                    ));
                }
            }
            tab.map(|t| t.title.clone())
        } else {
            None
        };

        let normalized_handle = match handle {
            Some(raw) => Some(validate_post_handle(raw)?),
            None => None,
        };

        if !is_owner_or_controller {
            let handle_allowed = normalized_handle.as_deref().is_some_and(|name| {
                instance
                    .open_handles
                    .iter()
                    .any(|declared| declared == "*" || declared == name)
            });
            if !handle_allowed {
                return Err(controlled_by_another_tab(svc, &instance));
            }
        }

        emit_app_message(
            svc,
            &instance.app_id,
            &instance.workspace_id,
            normalized_handle.as_deref(),
            caller_tab_id,
            sender_tab_title.as_deref(),
            payload,
        );
        Ok(instance.app_id)
    }

    pub fn update_state(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        state: Option<Value>,
    ) -> Result<WorkspaceAppStateResponse, WorkspaceAppError> {
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        check_controller(svc, caller_tab_id, &current)?;

        let (workspace_id, response) = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.state = state;
            (
                entry.instance.workspace_id.clone(),
                WorkspaceAppStateResponse {
                    app_id: entry.instance.app_id.clone(),
                    revision: entry.instance.revision,
                    state: entry.instance.state.clone(),
                },
            )
        };

        emit_app_state(svc, &response.app_id, &workspace_id, &response.state);
        emit_apps_changed(svc, &workspace_id);
        Ok(response)
    }

    pub fn get_state(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<WorkspaceAppStateResponse, WorkspaceAppError> {
        let instance = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        if let Some(tab_id) = caller_tab_id {
            let tab_ws = svc.mux.read().find_workspace_for_tab(tab_id);
            if tab_ws.as_deref() != Some(instance.workspace_id.as_str()) {
                return Err(WorkspaceAppError::Forbidden(
                    "Agent tabs cannot inspect apps in another workspace".into(),
                ));
            }
        }
        Ok(WorkspaceAppStateResponse {
            app_id: instance.app_id,
            revision: instance.revision,
            state: instance.state,
        })
    }

    pub fn reload(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        check_controller(svc, caller_tab_id, &current)?;

        let mut updated = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.revision = entry.instance.revision.saturating_add(1);
            entry.instance.clone()
        };
        refresh_controller_title(svc, &mut updated);
        emit_apps_changed(svc, &updated.workspace_id);
        Ok(updated)
    }

    pub fn close(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<String, WorkspaceAppError> {
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        check_controller(svc, caller_tab_id, &current)?;

        let removed = {
            let mut guard = self.inner.lock();
            guard.order.retain(|id| id != app_id);
            guard.active.remove(app_id)
        };
        let Some(entry) = removed else {
            return Err(WorkspaceAppError::NotFound(format!(
                "App '{app_id}' not found"
            )));
        };

        if !entry.instance.saved {
            if let Some(ephemeral) = entry.ephemeral_dir {
                store::cleanup_ephemeral_dir(&svc.agent_pad_data_dir, &ephemeral);
            }
        }
        emit_apps_changed(svc, &entry.instance.workspace_id);
        Ok(entry.instance.app_id)
    }

    pub fn delete_saved(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        workspace_id: &str,
        slug: &str,
    ) -> Result<(), WorkspaceAppError> {
        if caller_tab_id.is_some() {
            return Err(WorkspaceAppError::OwnerOnly(
                "Only the owner UI may delete saved workspace apps".into(),
            ));
        }
        validate_path_segment(workspace_id, "workspace_id")?;
        validate_slug(slug)?;

        let closed_any = {
            let mut guard = self.inner.lock();
            let matching: Vec<String> = guard
                .active
                .iter()
                .filter_map(|(id, entry)| {
                    (entry.instance.workspace_id == workspace_id
                        && entry.instance.slug.as_deref() == Some(slug))
                    .then(|| id.clone())
                })
                .collect();
            for id in &matching {
                guard.active.remove(id);
                guard.order.retain(|item| item != id);
            }
            !matching.is_empty()
        };

        let deleted_disk = store::delete_saved_app(&svc.agent_pad_data_dir, workspace_id, slug)?;
        if !closed_any && !deleted_disk {
            return Err(WorkspaceAppError::NotFound(format!(
                "Saved workspace app '{slug}' not found"
            )));
        }

        emit_apps_changed(svc, workspace_id);
        Ok(())
    }
}
