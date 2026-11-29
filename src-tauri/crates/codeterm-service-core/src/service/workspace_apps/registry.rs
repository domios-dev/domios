use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde_json::{json, Value};

use super::app_server::{start_app_server, AppServerHandle, MeshStateSlot};
use super::scope;
use super::store;
use super::types::{
    ActiveAppInstance, BindWorkspaceAppRequest, InstallWorkspaceAppRequest,
    LaunchWorkspaceAppRequest, ListAppsFilter, OpenWorkspaceAppRequest, SaveWorkspaceAppRequest,
    SaveWorkspaceAppResponse, SavedWorkspaceApp, SetWorkspaceAppHandlesRequest,
    UninstallWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource, WorkspaceAppStateResponse,
    WorkspaceAppsSnapshot, WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    is_path_within, normalize_bundled_by_team, normalize_title, validate_entry, validate_local_url,
    validate_open_handles, validate_path_segment, validate_post_handle,
    validate_required_description, validate_required_icon, validate_slug,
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

fn check_control(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    instance: &ActiveAppInstance,
) -> Result<(), WorkspaceAppError> {
    if scope::has_full_control(svc, caller_tab_id, instance) {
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
        filter: &ListAppsFilter,
    ) -> Result<WorkspaceAppsSnapshot, WorkspaceAppError> {
        scope::validate_list_filter(filter)?;

        let mut active = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .filter(|entry| scope::matches_active_filter(&entry.instance, filter))
                .map(|entry| entry.instance.clone())
                .collect::<Vec<_>>()
        };
        for instance in &mut active {
            refresh_controller_title(svc, instance);
        }

        let saved = store::list_all_saved_apps(&svc.agent_pad_data_dir)
            .into_iter()
            .filter(|app| scope::matches_saved_filter(app, filter))
            .collect();

        Ok(WorkspaceAppsSnapshot { active, saved })
    }

    pub fn open(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: OpenWorkspaceAppRequest,
        api_port: u16,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let target =
            scope::resolve_open_target(svc, caller_tab_id, req.scope, req.workspace_id.as_deref())?;
        let title = normalize_title(req.title)?;
        let description = validate_required_description(req.description)?;
        let icon = validate_required_icon(req.icon)?;
        let bundled_by_team = normalize_bundled_by_team(req.bundled_by_team)?;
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
                        svc,
                        data_dir,
                        tab_id,
                        &target,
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
                    let target_file = ephemeral.join(&entry);
                    if let Some(parent) = target_file.parent() {
                        fs::create_dir_all(parent).map_err(|e| {
                            store::cleanup_ephemeral_dir(data_dir, &ephemeral);
                            WorkspaceAppError::Internal(format!("create app entry parent: {e}"))
                        })?;
                    }
                    fs::write(&target_file, html).map_err(|e| {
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
            workspace_id: target.workspace_id.clone(),
            scope: target.scope,
            bundled_by_team,
            title,
            description,
            icon,
            open_handles,
            saved: false,
            source,
            serve_url,
            controller_tab_id: target.controller_tab_id,
            controller_tab_title: target.controller_tab_title,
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

        emit_apps_changed(svc, &target.workspace_id);
        Ok(instance)
    }

    fn authorize_agent_dir(
        &self,
        svc: &ServiceContext,
        data_dir: &Path,
        tab_id: &str,
        target: &scope::ResolvedTarget,
        canonical_dir: &Path,
        is_ephemeral: bool,
    ) -> Result<(), WorkspaceAppError> {
        if is_ephemeral {
            let guard = self.inner.lock();
            let owned_by_other = guard.active.values().any(|entry| {
                entry.ephemeral_dir.as_deref() == Some(canonical_dir)
                    && !scope::has_full_control(svc, Some(tab_id), &entry.instance)
            });
            if owned_by_other {
                return Err(WorkspaceAppError::Forbidden(
                    "Ephemeral app directory belongs to another tab".into(),
                ));
            }
            return Ok(());
        }

        let in_workspace = target
            .workspace_cwd
            .as_deref()
            .is_some_and(|root| is_path_within(canonical_dir, Path::new(root)));
        let in_tab_cwd = target
            .caller_tab_cwd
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
        let saved = store::load_saved_app_by_slug(
            &svc.agent_pad_data_dir,
            &req.slug,
            req.workspace_id.as_deref(),
        )?;
        let target = scope::resolve_launch_target(
            svc,
            caller_tab_id,
            req.scope,
            req.workspace_id.as_deref(),
            &saved,
        )?;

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
            workspace_id: target.workspace_id.clone(),
            scope: target.scope,
            bundled_by_team: saved.bundled_by_team,
            title: saved.title,
            description: saved.description,
            icon: saved.icon,
            open_handles: saved.open_handles,
            saved: true,
            source,
            serve_url,
            controller_tab_id: target.controller_tab_id,
            controller_tab_title: target.controller_tab_title,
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

        emit_apps_changed(svc, &target.workspace_id);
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

        check_control(svc, caller_tab_id, &current)?;

        let title = match req.title {
            Some(title) => normalize_title(Some(title))?,
            None => current.title.clone(),
        };
        let description = match req.description {
            Some(desc) => validate_required_description(Some(desc))?,
            None => validate_required_description(Some(current.description.clone()))?,
        };
        let icon = match req.icon {
            Some(icon) => validate_required_icon(Some(icon))?,
            None => validate_required_icon(Some(current.icon.clone()))?,
        };
        let open_handles = match req.open_handles {
            Some(handles) => validate_open_handles(&handles)?,
            None => current.open_handles.clone(),
        };
        let bundled_by_team = match req.bundled_by_team {
            Some(team) => normalize_bundled_by_team(Some(team))?,
            None => current.bundled_by_team.clone(),
        };

        let now = now_epoch_ms();
        let existing = store::load_saved_app_by_slug(
            &svc.agent_pad_data_dir,
            &req.slug,
            Some(&current.workspace_id),
        )
        .ok();
        let (saved_id, created_at, mut installed_scopes, inherited_bundle) = match existing {
            Some(app) => (
                app.id,
                app.created_at,
                app.installed_scopes,
                app.bundled_by_team,
            ),
            None => (current.app_id.clone(), current.created_at, Vec::new(), None),
        };
        if !installed_scopes.contains(&current.scope) {
            installed_scopes.push(current.scope.clone());
        }
        let final_bundled = bundled_by_team.or(inherited_bundle);

        let base_manifest = SavedWorkspaceApp {
            id: saved_id,
            slug: req.slug.clone(),
            workspace_id: current.workspace_id.clone(),
            scope: current.scope.clone(),
            installed_scopes,
            bundled_by_team: final_bundled.clone(),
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
            entry.instance.bundled_by_team = final_bundled;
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

    pub fn install(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: InstallWorkspaceAppRequest,
    ) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        let resolved_scope = {
            let mux = svc.mux.read();
            scope::validate_and_resolve_scope(&mux, caller_tab_id, req.scope, true)?
        };
        let (dir, mut saved) =
            store::load_saved_app_with_dir(&svc.agent_pad_data_dir, &req.slug, None)?;
        if !saved.installed_scopes.contains(&saved.scope) {
            saved.installed_scopes.push(saved.scope.clone());
        }
        if !saved.installed_scopes.contains(&resolved_scope) {
            saved.installed_scopes.push(resolved_scope);
        }
        saved.updated_at = now_epoch_ms();
        store::write_manifest(&dir, &saved)?;
        emit_apps_changed(svc, &saved.workspace_id);
        Ok(saved)
    }

    pub fn uninstall(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: UninstallWorkspaceAppRequest,
    ) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        let resolved_scope = {
            let mux = svc.mux.read();
            scope::validate_and_resolve_scope(&mux, caller_tab_id, req.scope, true)?
        };
        let (dir, mut saved) =
            store::load_saved_app_with_dir(&svc.agent_pad_data_dir, &req.slug, None)?;
        if scope::is_bundled_scope(&saved, &resolved_scope) {
            let team_ref = saved.bundled_by_team.clone().unwrap_or_default();
            return Err(WorkspaceAppError::AppBundledWithTeam {
                bundled_by_team: team_ref,
                message: "Cannot uninstall an app from the team it is bundled with".into(),
            });
        }
        saved.installed_scopes.retain(|s| s != &resolved_scope);
        saved.updated_at = now_epoch_ms();
        store::write_manifest(&dir, &saved)?;
        emit_apps_changed(svc, &saved.workspace_id);
        Ok(saved)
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

        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
                .instance
                .clone()
        };

        let (new_scope, resolved_tab_id, resolved_title, new_workspace_id) = {
            let mux = svc.mux.read();
            scope::resolve_bind_update(&mux, &current, req)?
        };

        let updated = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.scope = new_scope;
            entry.instance.controller_tab_id = resolved_tab_id;
            entry.instance.controller_tab_title = resolved_title;
            entry.instance.workspace_id = new_workspace_id;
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
        check_control(svc, caller_tab_id, &current)?;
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

        let is_authorized_controller = scope::has_full_control(svc, caller_tab_id, &instance);

        let sender_tab_title = if let Some(tab_id) = caller_tab_id {
            let mux = svc.mux.read();
            let tab = mux.get_tab(tab_id);
            if !is_authorized_controller {
                if tab.is_none() {
                    return Err(WorkspaceAppError::Forbidden(
                        "Caller tab is no longer active".into(),
                    ));
                }
                let tab_ws = mux.find_workspace_for_tab(tab_id);
                if instance.workspace_id.is_empty()
                    || tab_ws.as_deref() != Some(instance.workspace_id.as_str())
                {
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

        if !is_authorized_controller {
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
        check_control(svc, caller_tab_id, &current)?;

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
        if !scope::has_full_control(svc, caller_tab_id, &instance) {
            if let Some(tab_id) = caller_tab_id {
                let tab_ws = svc.mux.read().find_workspace_for_tab(tab_id);
                if instance.workspace_id.is_empty()
                    || tab_ws.as_deref() != Some(instance.workspace_id.as_str())
                {
                    return Err(WorkspaceAppError::Forbidden(
                        "Agent tabs cannot inspect apps in another workspace".into(),
                    ));
                }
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
        check_control(svc, caller_tab_id, &current)?;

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
        check_control(svc, caller_tab_id, &current)?;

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
        workspace_id: Option<&str>,
        slug: &str,
    ) -> Result<(), WorkspaceAppError> {
        if caller_tab_id.is_some() {
            return Err(WorkspaceAppError::OwnerOnly(
                "Only the owner UI may delete saved workspace apps".into(),
            ));
        }
        if let Some(ws) = workspace_id.filter(|s| !s.is_empty()) {
            validate_path_segment(ws, "workspace_id")?;
        }
        validate_slug(slug)?;

        let saved_opt =
            store::load_saved_app_by_slug(&svc.agent_pad_data_dir, slug, workspace_id).ok();
        if let Some(saved) = &saved_opt {
            if let Some(team_ref) = saved.bundled_by_team.as_deref() {
                return Err(WorkspaceAppError::AppBundledWithTeam {
                    bundled_by_team: team_ref.to_string(),
                    message: "Cannot delete an app bundled with an installed team".into(),
                });
            }
        }

        let closed_any = {
            let mut guard = self.inner.lock();
            let matching: Vec<String> = guard
                .active
                .iter()
                .filter_map(|(id, entry)| {
                    let slug_matches = entry.instance.slug.as_deref() == Some(slug);
                    let ws_matches = workspace_id
                        .filter(|s| !s.is_empty())
                        .is_none_or(|ws| entry.instance.workspace_id == ws);
                    (slug_matches && ws_matches).then(|| id.clone())
                })
                .collect();
            for id in &matching {
                guard.active.remove(id);
                guard.order.retain(|item| item != id);
            }
            !matching.is_empty()
        };

        let deleted_disk =
            store::delete_saved_app_by_slug(&svc.agent_pad_data_dir, slug, workspace_id)?;
        if !closed_any && !deleted_disk {
            return Err(WorkspaceAppError::NotFound(format!(
                "Saved workspace app '{slug}' not found"
            )));
        }

        let notify_ws = saved_opt
            .as_ref()
            .map(|s| s.workspace_id.as_str())
            .or(workspace_id)
            .unwrap_or("");
        emit_apps_changed(svc, notify_ws);
        Ok(())
    }
}
