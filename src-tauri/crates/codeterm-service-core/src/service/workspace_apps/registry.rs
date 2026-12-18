use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::{Condvar, Mutex};
use serde_json::{json, Value};

use super::app_server::{AppSitePool, BackendProxyTarget, MeshStateSlot};
use super::backend::{start_backend_for_app, ManagedBackend};
use super::builtin_apps;
use super::core_apps;
use super::paths::AppsPaths;
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{
    ActiveAppInstance, LaunchWorkspaceAppRequest, ListAppsFilter, OpenWorkspaceAppRequest,
    WorkspaceAppError, WorkspaceAppSource, WorkspaceAppsSnapshot,
};
use super::validation::{
    normalize_bundled_by_team, normalize_title, resolve_backend_cwd, resolve_open_save_slug,
    validate_backend_spec, validate_cli_spec, validate_embeds, validate_entry, validate_local_url,
    validate_open_handles, validate_opens, validate_optional_skill, validate_required_description,
    validate_required_icon, validate_slug, validate_when,
};
use crate::service::ServiceContext;

pub(super) struct ActiveEntry {
    creator: Option<AppCreator>,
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
    pub(super) launch_lock: Mutex<()>,
    #[cfg(debug_assertions)]
    pub(super) source_override_lock: Mutex<()>,
    launch_reservations: Mutex<HashSet<String>>,
    launch_ready: Condvar,
    ended_tab_scopes: Mutex<Vec<String>>,
    sites: AppSitePool,
    remote_frames: super::remote_frames::RemoteFrameTickets,
    mesh: MeshStateSlot,
    watchers: Mutex<Option<watch::AppWatchManager>>,
    pub(super) inspect: Arc<super::inspect::InspectRelayHub>,
    pub(super) placement: Arc<super::placement::PlacementRelayHub>,
    pub(super) restored: std::sync::atomic::AtomicBool,
    pub(super) move_in_progress: std::sync::atomic::AtomicBool,
    #[cfg(any(test, feature = "test-support"))]
    test_backend_targets: Mutex<HashMap<String, BackendProxyTarget>>,
}

impl WorkspaceAppsRegistry {
    fn stop_watchers_and_backends(&self) {
        self.watchers.lock().take();
        self.remote_frames.clear();
        #[cfg(any(test, feature = "test-support"))]
        self.test_backend_targets.lock().clear();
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

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn shutdown_for_test(&self) {
        self.stop_watchers_and_backends();
    }
}

impl Drop for WorkspaceAppsRegistry {
    fn drop(&mut self) {
        self.stop_watchers_and_backends();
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
    log::debug!(
        "[mux-timing] emit type=workspace-app-message app={app_id} at_us={}",
        crate::startup::boot_timing::timestamp_us()
    );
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

    pub(crate) fn controller_tab_id(&self, app_id: &str) -> Option<String> {
        let guard = self.inner.lock();
        guard
            .active
            .get(app_id)
            .and_then(|entry| entry.instance.controller_tab_id.clone())
    }

    pub fn resolve_content_source(&self, app_id: &str) -> Option<WorkspaceAppSource> {
        let guard = self.inner.lock();
        guard
            .active
            .get(app_id)
            .map(|entry| entry.instance.source.clone())
    }

    pub fn remote_frames(&self) -> &super::remote_frames::RemoteFrameTickets {
        &self.remote_frames
    }

    pub fn active_entry_path(&self, app_id: &str) -> Option<String> {
        let guard = self.inner.lock();
        let entry = guard.active.get(app_id)?;
        super::remote_frames::entry_path_for_instance(&entry.instance)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn attach_test_backend(&self, app_id: &str, port: u16, mount: &str) {
        self.test_backend_targets.lock().insert(
            app_id.to_owned(),
            BackendProxyTarget::Running {
                port,
                mount: mount.to_owned(),
            },
        );
    }

    #[cfg(any(test, feature = "test-support"))]
    fn test_backend_target(&self, app_id: &str) -> Option<BackendProxyTarget> {
        self.test_backend_targets.lock().get(app_id).cloned()
    }

    #[cfg(not(any(test, feature = "test-support")))]
    fn test_backend_target(&self, _app_id: &str) -> Option<BackendProxyTarget> {
        None
    }

    pub fn resolve_content_target(
        &self,
        app_id: &str,
    ) -> Option<(
        WorkspaceAppSource,
        Option<BackendProxyTarget>,
        Option<String>,
    )> {
        let (source, backend, spec_mount, runtime_err, upstream) = {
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
                core_apps::instance_core_backend(&entry.instance),
            )
        };
        let target = match backend {
            Some(b) => Some(b.proxy_target()),
            None => self.test_backend_target(app_id).or_else(|| {
                spec_mount.map(|mount| BackendProxyTarget::Unavailable {
                    mount,
                    error: runtime_err,
                })
            }),
        };
        Some((source, target, upstream))
    }

    pub fn forbidden_ports(&self, svc: &ServiceContext, api_port: u16) -> Vec<u16> {
        forbidden_ports(svc, api_port)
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

        let all_saved = core_apps::collect_all_saved_apps(svc);
        let is_unfiltered = filter.workspace_id.is_none()
            && filter.scope.is_none()
            && filter.team_id.is_none()
            && filter.tab_id.is_none();
        let (available, channel_status) = if is_unfiltered {
            let listing = super::channel_apps::list_official_channel_apps(svc, &all_saved);
            (listing.available, Some(listing.status))
        } else {
            (Vec::new(), None)
        };
        let saved = all_saved
            .into_iter()
            .filter(|app| scope::matches_saved_filter(app, filter))
            .collect();

        Ok(WorkspaceAppsSnapshot {
            active,
            saved,
            available,
            channel_status,
        })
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
        let requested_workspace_id = req.workspace_id.clone();
        let target =
            scope::resolve_open_target(svc, caller_tab_id, req.scope, req.workspace_id.as_deref())?;
        let title = normalize_title(req.title)?;
        let description = validate_required_description(req.description)?;
        let icon = validate_required_icon(req.icon)?;
        let bundled_by_team = normalize_bundled_by_team(req.bundled_by_team)?;
        scope::check_bundled_by_team_for_caller(svc, caller_tab_id, bundled_by_team.as_deref())?;
        let team_ids = scope::target_team_ids(
            svc,
            &target.scope,
            target.controller_tab_id.as_deref(),
            bundled_by_team.as_deref(),
        )?;
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;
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
        let _site_lease = self.app_site_lease(&app_id);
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
                    let serve_url = self.app_serve_url(svc, &app_id, "").inspect_err(|_| {
                        if let Some(dir) = &ephemeral {
                            store::cleanup_ephemeral_dir(apps_root, dir);
                        }
                    })?;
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
                    let serve_url = self.app_serve_url(svc, &app_id, &entry)?;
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
                    let serve_url = self.app_serve_url(svc, &app_id, &entry).inspect_err(|_| {
                        store::cleanup_ephemeral_dir(apps_root, &ephemeral);
                    })?;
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
                    caller_tab_id: caller_tab_id.map(str::to_owned),
                    requested_workspace_id,
                    initial_root: apps_root.to_path_buf(),
                    initial_identities: identities,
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
                Some(&serve_url),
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
            frame_url: self.app_frame_url(&app_id, &serve_url),
            serve_url,
            controller_tab_id: target.controller_tab_id,
            controller_tab_title: target.controller_tab_title,
            revision: 1,
            state: None,
            created_at: now_epoch_ms(),
        };

        let backend_for_watch = managed_backend.clone();
        let published = self.publish_open_instance(
            svc,
            lifecycle::OpenInstancePublication {
                caller_tab_id,
                requested_workspace_id: requested_workspace_id.as_deref(),
                identities: &identities,
                team_ids: &team_ids,
                instance: &instance,
                apps_root,
                ephemeral_dir,
                managed_backend,
                backend_base_dir,
            },
        );
        if let Err(error) = published {
            if let Some(backend) = &backend_for_watch {
                backend.stop();
            }
            if let Some(dir) = &created_temp_ephemeral {
                store::cleanup_ephemeral_dir(apps_root, dir);
            }
            return Err(error);
        }
        if let Some(backend) = backend_for_watch {
            self.attach_backend_exit_listener(svc, &app_id, &backend);
        }
        self.sync_app_watch(svc, &app_id, &instance.source);

        emit_apps_changed(svc, &target.workspace_id);
        if instance.saved {
            super::mem_index::refresh(svc);
        }
        Ok(instance)
    }

    pub fn launch(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: LaunchWorkspaceAppRequest,
        api_port: u16,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        validate_slug(&req.slug)?;
        let requested_workspace_id = req.workspace_id.clone();
        if let Some(entry) = surface_apps::find_surface_app_by_slug(svc, &req.slug) {
            return surface_apps::launch_surface_app(svc, caller_tab_id, req, entry);
        }
        if req.url.is_some() {
            return Err(WorkspaceAppError::BadRequest(
                "url is only supported when launching a native surface app".into(),
            ));
        }
        let _reservation = self.reserve_launch(&req.slug);
        let apps_paths = AppsPaths::from_service(svc);
        let mut builtin_desc: Option<&'static builtin_apps::BuiltinAppDescriptor> = None;
        let (saved_dir, saved) = match builtin_apps::find_builtin_app_by_slug(svc, &req.slug) {
            Some((saved, desc)) => {
                builtin_desc = Some(desc);
                (PathBuf::new(), saved)
            }
            None => match super::fork::find_bundled_or_fork(svc, &req.slug) {
                Some(resolved) => resolved,
                None => store::load_saved_app_with_dir(
                    apps_paths.root(),
                    &req.slug,
                    req.workspace_id.as_deref(),
                )?,
            },
        };
        let mut saved = saved;
        super::source_override::apply(apps_paths.root(), &mut saved);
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
                if let Some(moved) = self.reuse_or_move_singleton_builtin(
                    svc,
                    caller_tab_id,
                    requested_workspace_id.as_deref(),
                    desc.id,
                    &saved.slug,
                    &target,
                )? {
                    return Ok(moved);
                }
            }
        }
        if let Some(mut running) = self.running_instance(&saved.slug, &target.scope) {
            refresh_controller_title(svc, &mut running);
            return Ok(running);
        }
        let mut team_ids = scope::app_team_ids(svc, Some(&saved), &target.scope)?;
        team_ids.extend(scope::target_team_ids(
            svc,
            &target.scope,
            target.controller_tab_id.as_deref(),
            saved.bundled_by_team.as_deref(),
        )?);
        team_ids.sort();
        team_ids.dedup();
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;
        let saved_snapshot = saved.clone();
        let backend_spec = saved
            .backend
            .as_ref()
            .map(validate_backend_spec)
            .transpose()?;

        let app_id = new_app_id();
        let _site_lease = self.app_site_lease(&app_id);
        let (source, serve_url, app_dir_opt) = match saved.source {
            WorkspaceAppSource::Dir { path, entry } => {
                let entry = validate_entry(&entry)?;
                let dir_path = PathBuf::from(&path);
                if !dir_path.is_dir() {
                    return Err(WorkspaceAppError::NotFound(
                        "Saved app directory is missing on disk".into(),
                    ));
                }
                let serve_url = self.app_serve_url(svc, &app_id, &entry)?;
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
                let serve_url = self.app_serve_url(svc, &app_id, "")?;
                (WorkspaceAppSource::Backend, serve_url, Some(saved_dir))
            }
            WorkspaceAppSource::Builtin { id } => {
                let serve_url = self.app_serve_url(svc, &app_id, "index.html")?;
                (WorkspaceAppSource::Builtin { id }, serve_url, None)
            }
            WorkspaceAppSource::Core { slug, entry } => core_apps::core_launch_source(
                svc,
                slug,
                entry,
                &app_id,
                &self.ensure_app_origin(svc, &app_id)?,
                &svc.agent_pad_data_dir,
                backend_spec.is_some(),
            )?,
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

        let (managed_backend, backend_base_dir, backend_runtime) =
            super::node_runtime::launch_backend(
                backend_spec.as_ref(),
                &source,
                saved.core,
                &app_id,
                &saved.slug,
                app_dir_opt,
                apps_paths.root(),
                &serve_url,
            )?;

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
            frame_url: self.app_frame_url(&app_id, &serve_url),
            serve_url,
            controller_tab_id: target.controller_tab_id,
            controller_tab_title: target.controller_tab_title,
            revision: 1,
            state: None,
            created_at: now_epoch_ms(),
        };

        let backend_for_watch = managed_backend.clone();
        let published = self.publish_launch_instance(
            svc,
            LaunchInstancePublication {
                caller_tab_id,
                requested_workspace_id: requested_workspace_id.as_deref(),
                identities: &identities,
                team_ids: &team_ids,
                instance: &instance,
                saved: &saved_snapshot,
                apps_root: apps_paths.root(),
                singleton_builtin_id: builtin_desc
                    .filter(|desc| desc.singleton)
                    .map(|desc| desc.id),
                managed_backend,
                backend_base_dir,
            },
        );
        match published {
            Ok(Some(mut existing)) => {
                if let Some(backend) = &backend_for_watch {
                    backend.stop();
                }
                refresh_controller_title(svc, &mut existing);
                return Ok(existing);
            }
            Ok(None) => {}
            Err(error) => {
                if let Some(backend) = &backend_for_watch {
                    backend.stop();
                }
                return Err(error);
            }
        }
        if let Some(backend) = backend_for_watch {
            self.attach_backend_exit_listener(svc, &app_id, &backend);
        }
        self.sync_app_watch(svc, &app_id, &instance.source);

        emit_apps_changed(svc, &target.workspace_id);
        Ok(instance)
    }

    pub(crate) fn mark_tab_scope_ended(&self, tab_id: &str) {
        self.ended_tab_scopes.lock().push(tab_id.to_string());
    }

    pub(crate) fn close_ended_tab_scopes(&self, svc: &ServiceContext) {
        let ended = std::mem::take(&mut *self.ended_tab_scopes.lock());
        if let Err(error) = svc.with_app_root_read(|| {
            let removed = {
                let mux = svc.mux.read();
                self.take_active_instances(|entry| {
                    scope_should_close(
                        &entry.instance.scope,
                        entry.creator.as_ref().map(|owner| owner.tab_id.as_str()),
                        &ended,
                        |id| mux.get_tab(id).is_some(),
                    )
                })
            };
            for entry in removed {
                self.finish_active_close(svc, entry);
            }
        }) {
            log::warn!("[workspace-apps] tab close cleanup failed: {error}");
        }
    }

    fn take_active_instances(&self, matches: impl Fn(&ActiveEntry) -> bool) -> Vec<ActiveEntry> {
        let mut guard = self.inner.lock();
        let ids: HashSet<String> = guard
            .active
            .iter()
            .filter(|(_, entry)| matches(entry))
            .map(|(id, _)| id.clone())
            .collect();
        guard.order.retain(|id| !ids.contains(id));
        ids.into_iter()
            .filter_map(|id| guard.active.remove(&id))
            .collect()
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
        self.remove_active_instance(svc, caller_tab_id, &current)
    }

    fn finish_active_close(&self, svc: &ServiceContext, entry: ActiveEntry) -> String {
        let app_id = &entry.instance.app_id;
        self.persist_delete(svc, app_id);
        self.release_app_site(app_id);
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
        emit_apps_changed(svc, &entry.instance.workspace_id);
        entry.instance.app_id
    }
}

mod app_sites;
mod authorize;
mod delete_saved;
mod launch_reservation;
mod lifecycle;
mod singleton;
pub(super) use lifecycle::scope_can_register;
pub use lifecycle::AppAssociationEvidence;
use lifecycle::{scope_should_close, AppCreator};
pub(super) use lifecycle::{LaunchInstancePublication, OpenInstancePublication};
mod persist;
mod watch;

#[cfg(test)]
mod persist_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod watch_tests;
