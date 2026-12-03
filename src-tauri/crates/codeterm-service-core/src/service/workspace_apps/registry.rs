use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde_json::{json, Value};

use super::app_server::{
    start_app_server, AppServerHandle, AppServerTarget, BackendProxyTarget, MeshStateSlot,
};
use super::backend::{start_backend_for_app, ManagedBackend};
use super::builtin_apps;
use super::core_apps;
use super::paths::AppsPaths;
use super::plugin_apps;
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{
    ActiveAppInstance, LaunchWorkspaceAppRequest, ListAppsFilter, OpenWorkspaceAppRequest,
    WorkspaceAppError, WorkspaceAppSource, WorkspaceAppsSnapshot,
};
use super::validation::{
    is_path_within, normalize_bundled_by_team, normalize_title, resolve_backend_cwd,
    resolve_open_save_slug, validate_backend_spec, validate_cli_spec, validate_embeds,
    validate_entry, validate_local_url, validate_open_handles, validate_opens,
    validate_optional_skill, validate_path_segment, validate_required_description,
    validate_required_icon, validate_slug, validate_when,
};
use crate::service::ServiceContext;
use crate::MeshStateHandle;

pub(super) struct ActiveEntry {
    pub(super) instance: ActiveAppInstance,
    pub(super) ephemeral_dir: Option<PathBuf>,
    pub(super) backend: Option<Arc<ManagedBackend>>,
    pub(super) backend_base_dir: Option<PathBuf>,
    pub(super) granted_library_roots: Vec<PathBuf>,
    pub(super) watch_generation: u64,
}

#[derive(Default)]
pub(super) struct RegistryInner {
    pub(super) active: HashMap<String, ActiveEntry>,
    pub(super) order: Vec<String>,
}

#[derive(Default)]
pub struct WorkspaceAppsRegistry {
    pub(super) inner: Arc<Mutex<RegistryInner>>,
    server: Mutex<Option<AppServerHandle>>,
    mesh: MeshStateSlot,
    watchers: Mutex<Option<watch::AppWatchManager>>,
    pub(super) inspect: Arc<super::inspect::InspectRelayHub>,
    pub(super) restored: std::sync::atomic::AtomicBool,
    pub(super) move_in_progress: std::sync::atomic::AtomicBool,
}

impl Drop for WorkspaceAppsRegistry {
    fn drop(&mut self) {
        self.watchers.lock().take();
        let backends: Vec<Arc<ManagedBackend>> = {
            let mut guard = self.inner.lock();
            guard
                .active
                .drain()
                .filter_map(|(_, entry)| entry.backend)
                .collect()
        };
        for backend in backends {
            backend.stop();
        }
    }
}

pub(super) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn new_app_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("app_{}", &hex[..8])
}

pub(crate) fn clean_display_path(path: &Path) -> String {
    codeterm_paths::strip_verbatim_prefix(&path.to_string_lossy())
}

pub(super) fn emit_apps_changed(svc: &ServiceContext, workspace_id: &str) {
    svc.ui.emit(
        "workspace-apps-changed",
        json!({ "workspace_id": workspace_id }),
    );
}

pub(super) fn emit_app_updated(svc: &ServiceContext, instance: &ActiveAppInstance) {
    svc.ui.emit(
        "workspace-app-updated",
        json!({
            "app_id": instance.app_id,
            "slug": instance.slug,
            "workspace_id": instance.workspace_id,
            "revision": instance.revision,
            "instance": instance,
        }),
    );
}

pub(super) fn emit_app_message(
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

pub(super) fn emit_app_state(
    svc: &ServiceContext,
    app_id: &str,
    workspace_id: &str,
    state: &Option<Value>,
) {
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

pub(super) fn refresh_controller_title(svc: &ServiceContext, instance: &mut ActiveAppInstance) {
    if let Some(tab_id) = instance.controller_tab_id.as_deref() {
        let live_title = svc.mux.read().get_tab(tab_id).map(|tab| tab.title.clone());
        if let Some(title) = live_title {
            instance.controller_tab_title = Some(title);
        }
    }
}

pub(super) fn controlled_by_another_tab(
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

pub(super) fn check_control(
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

    pub fn resolve_content_scope(&self, app_id: &str) -> Option<super::types::AppScope> {
        let guard = self.inner.lock();
        guard
            .active
            .get(app_id)
            .map(|entry| entry.instance.scope.clone())
    }

    pub fn resolve_content_target(
        &self,
        app_id: &str,
    ) -> Option<(WorkspaceAppSource, Option<BackendProxyTarget>)> {
        let (source, backend, spec_mount, runtime_err) = {
            let guard = self.inner.lock();
            let entry = guard.active.get(app_id)?;
            (
                entry.instance.source.clone(),
                entry.backend.clone(),
                entry.instance.backend.as_ref().map(|b| b.mount.clone()),
                entry
                    .instance
                    .backend_runtime
                    .as_ref()
                    .and_then(|r| r.error.clone()),
            )
        };
        let target = match backend {
            Some(b) => Some(b.proxy_target()),
            None => spec_mount.map(|mount| BackendProxyTarget::Unavailable {
                mount,
                error: runtime_err,
            }),
        };
        Some((source, target))
    }

    pub fn forbidden_ports(&self, svc: &ServiceContext, api_port: u16) -> Vec<u16> {
        forbidden_ports(svc, api_port)
    }

    pub(super) fn ensure_server_port(
        &self,
        svc: &ServiceContext,
    ) -> Result<u16, WorkspaceAppError> {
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
            let (source, scope, backend, spec_mount, runtime_err) = {
                let guard = inner.lock();
                let entry = guard.active.get(app_id)?;
                (
                    entry.instance.source.clone(),
                    entry.instance.scope.clone(),
                    entry.backend.clone(),
                    entry.instance.backend.as_ref().map(|b| b.mount.clone()),
                    entry
                        .instance
                        .backend_runtime
                        .as_ref()
                        .and_then(|r| r.error.clone()),
                )
            };
            let proxy_target = match backend {
                Some(b) => Some(b.proxy_target()),
                None => spec_mount.map(|mount| BackendProxyTarget::Unavailable {
                    mount,
                    error: runtime_err,
                }),
            };
            match source {
                WorkspaceAppSource::Dir { path, entry } => Some(AppServerTarget::Dir {
                    root: PathBuf::from(path),
                    entry,
                    backend: proxy_target,
                }),
                WorkspaceAppSource::Backend => Some(AppServerTarget::Backend {
                    backend: proxy_target.unwrap_or_else(|| BackendProxyTarget::Unavailable {
                        mount: "/".to_string(),
                        error: None,
                    }),
                }),
                WorkspaceAppSource::Builtin { id } => Some(AppServerTarget::Builtin { id }),
                WorkspaceAppSource::Core { slug, entry } => {
                    Some(AppServerTarget::Core { slug, entry, scope })
                }
                WorkspaceAppSource::Url { .. } | WorkspaceAppSource::Surface { .. } => None,
            }
        });
        let handle = start_app_server(&svc.rt, lookup, Arc::clone(&self.mesh), svc.weak_self())?;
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

        let entries: Vec<(ActiveAppInstance, Option<Arc<ManagedBackend>>)> = {
            let guard = self.inner.lock();
            guard
                .order
                .iter()
                .filter_map(|id| guard.active.get(id))
                .filter(|entry| scope::matches_active_filter(&entry.instance, filter))
                .map(|entry| (entry.instance.clone(), entry.backend.clone()))
                .collect()
        };
        let mut active = Vec::with_capacity(entries.len());
        for (mut instance, backend) in entries {
            if let Some(b) = backend {
                instance.backend_runtime = Some(b.runtime_info());
            }
            refresh_controller_title(svc, &mut instance);
            active.push(instance);
        }
        for instance in surface_apps::list_active_surface_apps(svc) {
            if scope::matches_active_filter(&instance, filter) {
                active.push(instance);
            }
        }

        let saved = core_apps::collect_all_saved_apps(svc)
            .into_iter()
            .filter(|app| scope::matches_saved_filter(app, filter))
            .collect();

        Ok(WorkspaceAppsSnapshot { active, saved })
    }

    pub fn list_for_caller(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        filter: &ListAppsFilter,
    ) -> Result<WorkspaceAppsSnapshot, WorkspaceAppError> {
        let mut snapshot = self.list(svc, filter)?;
        super::scope_visibility::filter_saved_for_caller(svc, caller_tab_id, &mut snapshot.saved);
        Ok(snapshot)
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
        let opens = req.opens.as_deref().map(validate_opens).transpose()?;
        let mut embeds = req.embeds.as_deref().map(validate_embeds).transpose()?;
        let when = req.when.as_deref().map(validate_when).transpose()?;
        let cli = req.cli.as_ref().map(validate_cli_spec).transpose()?;
        let skill = validate_optional_skill(req.skill)?;
        let backend_spec = req
            .backend
            .as_ref()
            .map(validate_backend_spec)
            .transpose()?;
        let save_slug = resolve_open_save_slug(req.save, req.slug.as_deref(), &title)?;

        if req.source.is_some()
            && (req.dir.is_some() || req.url.is_some() || req.watch_path.is_some())
        {
            return Err(WorkspaceAppError::BadRequest(
                "Specify either 'source' or 'dir'/'url', not both".into(),
            ));
        }
        if req.dir.is_some() && req.url.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "Specify either 'dir' or 'url', not both".into(),
            ));
        }
        if req.watch_path.is_some() && req.url.is_none() {
            return Err(WorkspaceAppError::BadRequest(
                "watch_path is only supported for 'url' app sources".into(),
            ));
        }

        let app_id = new_app_id();
        let apps_paths = AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();
        let pad_data_dir = &svc.agent_pad_data_dir;
        let allowed_saved_dir = save_slug
            .as_deref()
            .map(|slug| apps_paths.saved_app_dir(slug))
            .transpose()?;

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
                (None, Some(url)) => Some(WorkspaceAppSource::Url {
                    url,
                    watch_path: req.watch_path,
                }),
                (None, None) if req.html.is_none() && backend_spec.is_some() => {
                    Some(WorkspaceAppSource::Backend)
                }
                (None, None) => None,
                (Some(_), Some(_)) => unreachable!(),
            },
        };

        let (source, serve_url, ephemeral_dir, created_temp_ephemeral, app_dir_opt) =
            match requested_source {
                Some(WorkspaceAppSource::Url { url, watch_path }) => {
                    if backend_spec.is_some() {
                        return Err(WorkspaceAppError::BadRequest(
                            "Managed backend cannot be combined with an external 'url' source"
                                .into(),
                        ));
                    }
                    let forbidden = forbidden_ports(svc, api_port);
                    let validated = validate_local_url(&url, &forbidden)?;
                    let resolved_watch_path = match watch_path {
                        Some(raw_watch) => {
                            let fallback_base = target
                                .caller_tab_cwd
                                .as_deref()
                                .or(target.workspace_cwd.as_deref())
                                .map(PathBuf::from);
                            let canonical = watch::resolve_watch_path_dir(
                                &raw_watch,
                                fallback_base.as_deref(),
                            )?;
                            let is_ephemeral = store::is_ephemeral_app_dir(apps_root, &canonical);
                            if let Some(tab_id) = caller_tab_id {
                                self.authorize_agent_dir(
                                    svc,
                                    pad_data_dir,
                                    tab_id,
                                    &target,
                                    &canonical,
                                    is_ephemeral,
                                    allowed_saved_dir.as_deref(),
                                )?;
                            }
                            Some(clean_display_path(&canonical))
                        }
                        None => None,
                    };
                    (
                        WorkspaceAppSource::Url {
                            url: validated.clone(),
                            watch_path: resolved_watch_path,
                        },
                        validated,
                        None,
                        None,
                        None,
                    )
                }
                Some(WorkspaceAppSource::Backend) => {
                    let Some(spec) = backend_spec.as_ref() else {
                        return Err(WorkspaceAppError::BadRequest(
                            "App source 'backend' requires a 'backend' specification".into(),
                        ));
                    };
                    let fallback_base = target
                        .caller_tab_cwd
                        .as_deref()
                        .or(target.workspace_cwd.as_deref())
                        .map(PathBuf::from);
                    let (ephemeral, effective_fallback) =
                        if spec.cwd.is_none() && fallback_base.is_none() {
                            let dir = store::allocate_ephemeral_dir(apps_root, &app_id)?;
                            let canonical = dir.canonicalize().unwrap_or(dir);
                            (Some(canonical.clone()), Some(canonical))
                        } else {
                            (None, fallback_base)
                        };
                    let resolved_cwd = resolve_backend_cwd(
                        spec.cwd.as_deref(),
                        None,
                        effective_fallback.as_deref(),
                    )
                    .inspect_err(|_| {
                        if let Some(dir) = &ephemeral {
                            store::cleanup_ephemeral_dir(apps_root, dir);
                        }
                    })?;
                    if let Some(tab_id) = caller_tab_id {
                        let is_ephemeral = ephemeral.is_some()
                            || store::is_ephemeral_app_dir(apps_root, &resolved_cwd);
                        if let Err(err) = self.authorize_agent_dir(
                            svc,
                            pad_data_dir,
                            tab_id,
                            &target,
                            &resolved_cwd,
                            is_ephemeral,
                            allowed_saved_dir.as_deref(),
                        ) {
                            if let Some(dir) = &ephemeral {
                                store::cleanup_ephemeral_dir(apps_root, dir);
                            }
                            return Err(err);
                        }
                    }
                    let port = self.ensure_server_port(svc).inspect_err(|_| {
                        if let Some(dir) = &ephemeral {
                            store::cleanup_ephemeral_dir(apps_root, dir);
                        }
                    })?;
                    let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/");
                    let backend_app_dir = if spec
                        .cwd
                        .as_deref()
                        .is_some_and(|c| Path::new(c).is_absolute())
                    {
                        None
                    } else {
                        effective_fallback
                    };
                    (
                        WorkspaceAppSource::Backend,
                        serve_url,
                        ephemeral.clone(),
                        ephemeral,
                        backend_app_dir,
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
                    let is_ephemeral = store::is_ephemeral_app_dir(apps_root, &canonical_dir);
                    if let Some(tab_id) = caller_tab_id {
                        self.authorize_agent_dir(
                            svc,
                            pad_data_dir,
                            tab_id,
                            &target,
                            &canonical_dir,
                            is_ephemeral,
                            allowed_saved_dir.as_deref(),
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
                        is_ephemeral.then_some(canonical_dir.clone()),
                        None,
                        Some(canonical_dir),
                    )
                }
                Some(WorkspaceAppSource::Builtin { .. }) => {
                    return Err(WorkspaceAppError::BadRequest(
                        "Built-in apps must be launched via /api/apps/launch".into(),
                    ));
                }
                Some(WorkspaceAppSource::Core { .. }) => {
                    return Err(WorkspaceAppError::BadRequest(
                        "Core apps must be launched via /api/apps/launch".into(),
                    ));
                }
                Some(WorkspaceAppSource::Surface {
                    plugin_id,
                    surface_id,
                    ..
                }) => {
                    return Err(surface_apps::unsupported_surface_verb_error(
                        &plugin_id,
                        &surface_id,
                    ));
                }
                None => {
                    let entry = validate_entry(entry_override.as_deref().unwrap_or("index.html"))?;
                    let ephemeral = store::allocate_ephemeral_dir(apps_root, &app_id)?;
                    if let Some(html) = req.html {
                        let target_file = ephemeral.join(&entry);
                        if let Some(parent) = target_file.parent() {
                            fs::create_dir_all(parent).map_err(|e| {
                                store::cleanup_ephemeral_dir(apps_root, &ephemeral);
                                WorkspaceAppError::Internal(format!("create app entry parent: {e}"))
                            })?;
                        }
                        fs::write(&target_file, html).map_err(|e| {
                            store::cleanup_ephemeral_dir(apps_root, &ephemeral);
                            WorkspaceAppError::Internal(format!("write initial app HTML: {e}"))
                        })?;
                    }
                    let port = self.ensure_server_port(svc).inspect_err(|_| {
                        store::cleanup_ephemeral_dir(apps_root, &ephemeral);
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
                        Some(canonical.clone()),
                        Some(canonical.clone()),
                        Some(canonical),
                    )
                }
            };

        if let Some(spec) = backend_spec.as_ref() {
            if let Some(raw_cwd) = spec.cwd.as_deref() {
                let resolved = resolve_backend_cwd(Some(raw_cwd), app_dir_opt.as_deref(), None)
                    .inspect_err(|_| {
                        if let Some(dir) = &created_temp_ephemeral {
                            store::cleanup_ephemeral_dir(apps_root, dir);
                        }
                    })?;
                if Path::new(raw_cwd).is_absolute() {
                    if let Some(tab_id) = caller_tab_id {
                        let is_eph = store::is_ephemeral_app_dir(apps_root, &resolved);
                        if let Err(err) = self.authorize_agent_dir(
                            svc,
                            pad_data_dir,
                            tab_id,
                            &target,
                            &resolved,
                            is_eph,
                            allowed_saved_dir.as_deref(),
                        ) {
                            if let Some(dir) = &created_temp_ephemeral {
                                store::cleanup_ephemeral_dir(apps_root, dir);
                            }
                            return Err(err);
                        }
                    }
                }
            }
        }

        if embeds.is_none() {
            if let Some(dir) = app_dir_opt.as_deref() {
                embeds = store::read_embeds_from_dir(dir)?;
            }
        }
        if let Some(slug) = save_slug {
            return self.open_and_save_upgrade(
                svc,
                super::registry_ops::OpenSaveUpgradeParams {
                    is_agent_caller: caller_tab_id.is_some(),
                    target,
                    new_app_id: app_id,
                    slug,
                    title,
                    description,
                    icon,
                    bundled_by_team,
                    open_handles,
                    opens,
                    embeds,
                    when,
                    cli,
                    skill,
                    source,
                    backend_spec,
                    created_temp_ephemeral,
                    backend_fallback_dir: app_dir_opt,
                },
            );
        }

        let (managed_backend, backend_base_dir) = if let Some(spec) = backend_spec.as_ref() {
            match start_backend_for_app(
                spec,
                &app_id,
                None,
                app_dir_opt.as_deref(),
                None,
                apps_root,
            ) {
                Ok((b, base)) => (Some(b), Some(base)),
                Err(err) => {
                    if let Some(dir) = &created_temp_ephemeral {
                        store::cleanup_ephemeral_dir(apps_root, dir);
                    }
                    return Err(err);
                }
            }
        } else {
            (None, app_dir_opt)
        };
        let backend_runtime = managed_backend.as_ref().map(|b| b.runtime_info());

        let instance = ActiveAppInstance {
            app_id: app_id.clone(),
            slug: None,
            workspace_id: target.workspace_id.clone(),
            scope: target.scope,
            bundled_by_team,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            core: false,
            audience: None,
            title,
            description,
            icon,
            open_handles,
            opens: opens.unwrap_or_default(),
            embeds: embeds.unwrap_or_default(),
            when: when.unwrap_or_default(),
            cli,
            skill,
            forked_from: None,
            saved: false,
            source,
            backend: backend_spec,
            backend_runtime,
            serve_url,
            controller_tab_id: target.controller_tab_id,
            controller_tab_title: target.controller_tab_title,
            revision: 1,
            state: None,
            created_at: now_epoch_ms(),
        };

        let backend_for_watch = managed_backend.clone();
        {
            let mut guard = self.inner.lock();
            guard.order.push(app_id.clone());
            guard.active.insert(
                app_id.clone(),
                ActiveEntry {
                    instance: instance.clone(),
                    ephemeral_dir,
                    backend: managed_backend,
                    backend_base_dir,
                    granted_library_roots: Vec::new(),
                    watch_generation: 1,
                },
            );
        }
        if let Some(backend) = backend_for_watch {
            self.attach_backend_exit_listener(svc, &app_id, &backend);
        }
        self.sync_app_watch(svc, &app_id, &instance.source);

        self.persist_app(svc, &app_id);
        emit_apps_changed(svc, &target.workspace_id);
        Ok(instance)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn authorize_agent_dir(
        &self,
        svc: &ServiceContext,
        data_dir: &Path,
        tab_id: &str,
        target: &scope::ResolvedTarget,
        canonical_dir: &Path,
        is_ephemeral: bool,
        allowed_saved_dir: Option<&Path>,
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

        let in_own_saved_dir = allowed_saved_dir
            .and_then(|dir| dir.canonicalize().ok())
            .is_some_and(|saved_root| canonical_dir == saved_root);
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

        if !in_own_saved_dir && !in_workspace && !in_tab_cwd && !in_agent_pad {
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
        if let Some(entry) = surface_apps::find_surface_app_by_slug(svc, &req.slug) {
            return surface_apps::launch_surface_app(svc, caller_tab_id, req, entry);
        }
        if req.url.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "url is only supported when launching a native surface app".into(),
            ));
        }
        let apps_paths = AppsPaths::from_service(svc);
        let mut builtin_desc: Option<&'static builtin_apps::BuiltinAppDescriptor> = None;
        let (saved_dir, saved) = match builtin_apps::find_builtin_app_by_slug(svc, &req.slug) {
            Some((saved, desc)) => {
                builtin_desc = Some(desc);
                (PathBuf::new(), saved)
            }
            None => match core_apps::find_core_app_by_slug(svc, &req.slug) {
                Some(saved) => (PathBuf::new(), saved),
                None => match plugin_apps::find_plugin_app_by_slug(svc, &req.slug) {
                    Some((dir, saved, _)) => (dir, saved),
                    None => store::load_saved_app_with_dir(
                        apps_paths.root(),
                        &req.slug,
                        req.workspace_id.as_deref(),
                    )?,
                },
            },
        };
        let target = scope::resolve_launch_target(
            svc,
            caller_tab_id,
            req.scope,
            req.workspace_id.as_deref(),
            &saved,
        )?;
        super::scope_visibility::check_launch_visibility_for_caller(
            svc,
            caller_tab_id,
            &saved,
            &target.scope,
        )?;
        if let Some(desc) = builtin_desc {
            if desc.tab_only && !matches!(target.scope, super::types::AppScope::Tab { .. }) {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "Built-in app '{}' must be bound to a tab",
                    saved.slug
                )));
            }
            if desc.singleton {
                if let Some(moved) =
                    self.reuse_or_move_singleton_builtin(svc, desc.id, &saved.slug, &target)
                {
                    return Ok(moved);
                }
            }
        }
        let backend_spec = saved
            .backend
            .as_ref()
            .map(validate_backend_spec)
            .transpose()?;

        let app_id = new_app_id();
        let (source, serve_url, app_dir_opt) = match saved.source {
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
                (
                    WorkspaceAppSource::Dir { path, entry },
                    serve_url,
                    Some(dir_path),
                )
            }
            WorkspaceAppSource::Url { url, watch_path } => {
                if backend_spec.is_some() {
                    return Err(WorkspaceAppError::BadRequest(
                        "Managed backend cannot be combined with an external 'url' source".into(),
                    ));
                }
                let forbidden = forbidden_ports(svc, api_port);
                let validated = validate_local_url(&url, &forbidden)?;
                (
                    WorkspaceAppSource::Url {
                        url: validated.clone(),
                        watch_path,
                    },
                    validated,
                    None,
                )
            }
            WorkspaceAppSource::Backend => {
                if backend_spec.is_none() {
                    return Err(WorkspaceAppError::BadRequest(
                        "Saved backend app is missing its backend specification".into(),
                    ));
                }
                let port = self.ensure_server_port(svc)?;
                let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/");
                (WorkspaceAppSource::Backend, serve_url, Some(saved_dir))
            }
            WorkspaceAppSource::Builtin { id } => {
                let port = self.ensure_server_port(svc)?;
                let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/index.html");
                (WorkspaceAppSource::Builtin { id }, serve_url, None)
            }
            WorkspaceAppSource::Core { slug, entry } => {
                let entry = validate_entry(&entry)?;
                let port = self.ensure_server_port(svc)?;
                let serve_url = format!("http://127.0.0.1:{port}/apps/{app_id}/{entry}");
                (WorkspaceAppSource::Core { slug, entry }, serve_url, None)
            }
            WorkspaceAppSource::Surface {
                plugin_id,
                surface_id,
                ..
            } => {
                return Err(surface_apps::unsupported_surface_verb_error(
                    &plugin_id,
                    &surface_id,
                ));
            }
        };

        let (managed_backend, backend_base_dir) = if let Some(spec) = backend_spec.as_ref() {
            let (b, base) = start_backend_for_app(
                spec,
                &app_id,
                Some(&saved.slug),
                app_dir_opt.as_deref(),
                None,
                apps_paths.root(),
            )?;
            (Some(b), Some(base))
        } else {
            (None, app_dir_opt)
        };
        let backend_runtime = managed_backend.as_ref().map(|b| b.runtime_info());

        let instance = ActiveAppInstance {
            app_id: app_id.clone(),
            slug: Some(saved.slug),
            workspace_id: target.workspace_id.clone(),
            scope: target.scope,
            bundled_by_team: saved.bundled_by_team,
            bundled_by_plugin: saved.bundled_by_plugin,
            bundled_by_plugin_name: saved.bundled_by_plugin_name,
            core: saved.core,
            audience: saved.audience,
            title: saved.title,
            description: saved.description,
            icon: saved.icon,
            open_handles: saved.open_handles,
            opens: saved.opens,
            embeds: saved.embeds,
            when: saved.when,
            cli: saved.cli,
            skill: saved.skill,
            forked_from: saved.forked_from,
            saved: true,
            source,
            backend: backend_spec,
            backend_runtime,
            serve_url,
            controller_tab_id: target.controller_tab_id,
            controller_tab_title: target.controller_tab_title,
            revision: 1,
            state: None,
            created_at: now_epoch_ms(),
        };

        let backend_for_watch = managed_backend.clone();
        {
            let mut guard = self.inner.lock();
            guard.order.push(app_id.clone());
            guard.active.insert(
                app_id.clone(),
                ActiveEntry {
                    instance: instance.clone(),
                    ephemeral_dir: None,
                    backend: managed_backend,
                    backend_base_dir,
                    granted_library_roots: Vec::new(),
                    watch_generation: 1,
                },
            );
        }
        if let Some(backend) = backend_for_watch {
            self.attach_backend_exit_listener(svc, &app_id, &backend);
        }
        self.sync_app_watch(svc, &app_id, &instance.source);

        self.persist_app(svc, &app_id);
        emit_apps_changed(svc, &target.workspace_id);
        Ok(instance)
    }

    pub fn close(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<String, WorkspaceAppError> {
        if surface_apps::parse_surface_app_id(app_id).is_some() {
            return surface_apps::close_surface_app(svc, caller_tab_id, app_id);
        }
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

        self.inspect.clear_app(app_id);
        self.unregister_app_watch(app_id);
        self.stop_capture_for_closed_builtin(svc, &entry.instance);
        if let Some(backend) = entry.backend {
            backend.stop();
        }
        if !entry.instance.saved {
            if let Some(ephemeral) = entry.ephemeral_dir {
                store::cleanup_ephemeral_dir(AppsPaths::from_service(svc).root(), &ephemeral);
            }
        }
        self.persist_delete(svc, app_id);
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

        core_apps::forbid_protected_mutation(svc, slug, "delete")?;

        let apps_paths = AppsPaths::from_service(svc);
        let saved_opt = store::load_saved_app_by_slug(apps_paths.root(), slug, workspace_id).ok();
        if let Some(saved) = &saved_opt {
            if let Some(team_ref) = saved.bundled_by_team.as_deref() {
                return Err(WorkspaceAppError::AppBundledWithTeam {
                    bundled_by_team: team_ref.to_string(),
                    message: "Cannot delete an app bundled with an installed team".into(),
                });
            }
        }

        let (closed_ids, removed_backends) = {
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
            let mut backends = Vec::new();
            for id in &matching {
                if let Some(entry) = guard.active.remove(id) {
                    if let Some(backend) = entry.backend {
                        backends.push(backend);
                    }
                }
                guard.order.retain(|item| item != id);
            }
            (matching, backends)
        };
        let closed_any = !closed_ids.is_empty();
        for id in &closed_ids {
            self.inspect.clear_app(id);
            self.unregister_app_watch(id);
        }

        for backend in removed_backends {
            backend.stop();
        }
        for id in &closed_ids {
            self.persist_delete(svc, id);
        }

        let deleted_disk = store::delete_saved_app_by_slug(apps_paths.root(), slug, workspace_id)?;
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

mod lifecycle;
mod persist;
mod watch;

#[cfg(test)]
mod persist_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod watch_tests;
