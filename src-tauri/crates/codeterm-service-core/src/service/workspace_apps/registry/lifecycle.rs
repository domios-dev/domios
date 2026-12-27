use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::json;

use super::{
    clean_display_path, emit_app_updated, emit_apps_changed, now_epoch_ms,
    refresh_controller_title, watch, ActiveEntry, WorkspaceAppsRegistry,
};
use crate::service::workspace_apps::backend::{start_backend_for_app, ManagedBackend};
use crate::service::workspace_apps::builtin_apps;
use crate::service::workspace_apps::paths::AppsPaths;
use crate::service::workspace_apps::scope;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::surface_apps;
use crate::service::workspace_apps::types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendStatus, AppScope, SavedWorkspaceApp,
    WorkspaceAppBackendLogsResponse, WorkspaceAppError, WorkspaceAppSource,
};
use crate::service::workspace_apps::validation::is_path_within;
use crate::service::ServiceContext;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppAssociationEvidence {
    pub scope: AppScope,
    pub bundled_by_team: Option<String>,
    pub controller_tab_id: Option<String>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct AppCreator {
    pub(super) tab_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) team_id: Option<String>,
}

impl AppCreator {
    fn from_tab(tab: &crate::multiplexer::types::Tab) -> Self {
        Self {
            tab_id: tab.id.clone(),
            team_id: tab.team_id.clone(),
        }
    }
}

impl ActiveEntry {
    pub(in super::super) fn reassign_creator(
        &mut self,
        mux: &crate::multiplexer::state::MultiplexerState,
    ) {
        self.creator = self
            .instance
            .controller_tab_id
            .as_deref()
            .and_then(|id| mux.get_tab(id))
            .map(AppCreator::from_tab);
    }
}

pub(in super::super) struct OpenInstancePublication<'a> {
    pub caller_tab_id: Option<&'a str>,
    pub requested_workspace_id: Option<&'a str>,
    pub identities: &'a [scope::AppTeamIdentity],
    pub team_ids: &'a [String],
    pub instance: &'a ActiveAppInstance,
    pub apps_root: &'a Path,
    pub ephemeral_dir: Option<PathBuf>,
    pub managed_backend: Option<Arc<ManagedBackend>>,
    pub backend_base_dir: Option<PathBuf>,
}

pub(in super::super) struct LaunchInstancePublication<'a> {
    pub caller_tab_id: Option<&'a str>,
    pub requested_workspace_id: Option<&'a str>,
    pub identities: &'a [scope::AppTeamIdentity],
    pub team_ids: &'a [String],
    pub instance: &'a ActiveAppInstance,
    pub saved: &'a SavedWorkspaceApp,
    pub apps_root: &'a Path,
    pub singleton_builtin_id: Option<&'a str>,
    pub managed_backend: Option<Arc<ManagedBackend>>,
    pub backend_base_dir: Option<PathBuf>,
}

pub(super) fn entry_matches_saved_dir(
    id: &str,
    entry: &ActiveEntry,
    slug: &str,
    canonical_saved: Option<&Path>,
    extra_app_id: Option<&str>,
) -> bool {
    let matches_slug = entry.instance.slug.as_deref() == Some(slug);
    let matches_extra = extra_app_id == Some(id);
    let matches_dir = canonical_saved.is_some_and(|saved_root| {
        let base_match = entry
            .backend_base_dir
            .as_deref()
            .is_some_and(|dir| is_path_within(dir, saved_root));
        let source_match = match &entry.instance.source {
            WorkspaceAppSource::Dir { path, .. } => is_path_within(Path::new(path), saved_root),
            _ => false,
        };
        base_match || source_match
    });
    matches_slug || matches_extra || matches_dir
}

impl WorkspaceAppsRegistry {
    pub(in super::super) fn publish_launch_instance(
        &self,
        svc: &ServiceContext,
        publication: LaunchInstancePublication<'_>,
    ) -> Result<Option<ActiveAppInstance>, WorkspaceAppError> {
        let LaunchInstancePublication {
            caller_tab_id,
            requested_workspace_id,
            identities,
            team_ids,
            instance,
            saved,
            apps_root,
            singleton_builtin_id,
            managed_backend,
            backend_base_dir,
        } = publication;
        let app_id = instance.app_id.clone();
        let committed = scope::with_app_lifecycle_commit(
            svc,
            identities,
            caller_tab_id,
            Some(&instance.scope),
            || {
                let current_paths = AppsPaths::from_service(svc);
                if !super::super::paths::paths_equal(current_paths.root(), apps_root)
                    || scope::active_and_saved_team_ids(svc, instance, saved)?.as_slice()
                        != team_ids
                {
                    return Err(WorkspaceAppError::Forbidden("App target changed".into()));
                }
                super::super::registry_ops::validate_upgrade_authority(
                    svc,
                    current_paths.root(),
                    saved,
                )?;
                super::super::scope_visibility::check_launch_visibility_for_caller(
                    svc,
                    caller_tab_id,
                    saved,
                    &instance.scope,
                )?;
                let mux = svc.mux.read();
                scope::revalidate_open_target(
                    &mux,
                    caller_tab_id,
                    requested_workspace_id,
                    &instance.scope,
                    &instance.workspace_id,
                    instance.controller_tab_id.as_deref(),
                )?;
                let mut current_ids =
                    scope::app_team_ids_locked(&mux, Some(saved), &instance.scope)?;
                current_ids.extend(scope::active_app_team_ids_locked(
                    &mux,
                    instance,
                    &instance.scope,
                    instance.controller_tab_id.as_deref(),
                )?);
                current_ids.sort();
                current_ids.dedup();
                if current_ids.as_slice() != team_ids {
                    return Err(WorkspaceAppError::Forbidden(
                        "App Team admission changed".into(),
                    ));
                }
                let _launch = self.launch_lock.lock();
                if let Some(existing) = self.running_instance(saved.slug.as_str(), &instance.scope)
                {
                    return Ok(Some(existing));
                }
                let mut guard = self.inner.lock();
                if let Some(builtin_id) = singleton_builtin_id {
                    if guard.active.values().any(|entry| {
                        entry.instance.slug.as_deref() == Some(saved.slug.as_str())
                            || builtin_apps::singleton_builtin_id(&entry.instance.source)
                                == Some(builtin_id)
                    }) {
                        return Err(WorkspaceAppError::Forbidden(
                            "Singleton app changed during launch".into(),
                        ));
                    }
                }
                if !scope_can_register(&instance.scope, |id| mux.get_tab(id).is_some()) {
                    return Err(WorkspaceAppError::NotFound(
                        "App scope tab is no longer active".into(),
                    ));
                }
                guard.order.push(instance.app_id.clone());
                guard.active.insert(
                    instance.app_id.clone(),
                    ActiveEntry {
                        instance: instance.clone(),
                        creator: caller_tab_id
                            .and_then(|id| mux.get_tab(id))
                            .map(AppCreator::from_tab),
                        ephemeral_dir: None,
                        backend: managed_backend,
                        backend_base_dir,
                        granted_library_roots: Vec::new(),
                        watch_generation: 1,
                    },
                );
                drop(guard);
                drop(mux);
                self.persist_app(svc, &instance.app_id);
                Ok(None)
            },
        );
        self.publish_app_site(&app_id);
        committed
    }

    pub fn resolve_content_scope(&self, app_id: &str) -> Option<AppScope> {
        self.inner
            .lock()
            .active
            .get(app_id)
            .map(|entry| entry.instance.scope.clone())
    }

    pub(super) fn remove_active_instance(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        current: &ActiveAppInstance,
    ) -> Result<ActiveEntry, WorkspaceAppError> {
        let legacy_team =
            caller_tab_id.and_then(|caller| orphaned_controller_team(svc, caller, current));
        let team_ids = scope::stoppable_app_team_ids(&svc.mux.read(), current)?;
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;
        scope::with_app_lifecycle_commit(svc, &identities, None, None, || {
            let mux = svc.mux.read();
            if scope::stoppable_app_team_ids(&mux, current)? != team_ids {
                return Err(WorkspaceAppError::Forbidden(
                    "App Team admission changed".into(),
                ));
            }
            let mut guard = self.inner.lock();
            let entry = guard.active.get(&current.app_id).ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("App '{}' not found", current.app_id))
            })?;
            if entry.instance != *current {
                return Err(WorkspaceAppError::Forbidden("App changed".into()));
            }
            if !can_stop_instance(&mux, caller_tab_id, entry, legacy_team.as_deref()) {
                return Err(WorkspaceAppError::ControlledByAnotherTab {
                    controller_tab_id: stop_owner_tab(entry).map(str::to_owned),
                    controller_tab_title: stop_owner_tab(entry)
                        .and_then(|id| mux.get_tab(id).map(|tab| tab.title.clone()))
                        .or_else(|| current.controller_tab_title.clone()),
                });
            }
            guard.order.retain(|id| id != &current.app_id);
            let removed = guard.active.remove(&current.app_id).ok_or_else(|| {
                WorkspaceAppError::NotFound(format!("App '{}' not found", current.app_id))
            })?;
            drop(guard);
            drop(mux);
            Ok(removed)
        })
    }

    pub(in super::super) fn publish_open_instance(
        &self,
        svc: &ServiceContext,
        publication: OpenInstancePublication<'_>,
    ) -> Result<(), WorkspaceAppError> {
        let OpenInstancePublication {
            caller_tab_id,
            requested_workspace_id,
            identities,
            team_ids,
            instance,
            apps_root,
            ephemeral_dir,
            managed_backend,
            backend_base_dir,
        } = publication;
        let app_id = instance.app_id.clone();
        let committed = scope::with_app_lifecycle_commit(
            svc,
            identities,
            caller_tab_id,
            Some(&instance.scope),
            || {
                let current_paths = AppsPaths::from_service(svc);
                if !super::super::paths::paths_equal(current_paths.root(), apps_root) {
                    return Err(WorkspaceAppError::Forbidden("Apps root changed".into()));
                }
                let current_target = scope::resolve_open_target(
                    svc,
                    caller_tab_id,
                    Some(instance.scope.clone()),
                    requested_workspace_id,
                )?;
                if current_target.scope != instance.scope
                    || current_target.workspace_id != instance.workspace_id
                    || current_target.controller_tab_id != instance.controller_tab_id
                    || scope::target_team_ids(
                        svc,
                        &instance.scope,
                        instance.controller_tab_id.as_deref(),
                        instance.bundled_by_team.as_deref(),
                    )?
                    .as_slice()
                        != team_ids
                {
                    return Err(WorkspaceAppError::Forbidden("App target changed".into()));
                }
                scope::check_bundled_by_team_for_caller(
                    svc,
                    caller_tab_id,
                    instance.bundled_by_team.as_deref(),
                )?;
                let mux = svc.mux.read();
                scope::revalidate_open_target(
                    &mux,
                    caller_tab_id,
                    requested_workspace_id,
                    &instance.scope,
                    &instance.workspace_id,
                    instance.controller_tab_id.as_deref(),
                )?;
                let mut guard = self.inner.lock();
                if !scope_can_register(&instance.scope, |id| mux.get_tab(id).is_some()) {
                    return Err(WorkspaceAppError::NotFound(
                        "App scope tab is no longer active".into(),
                    ));
                }
                guard.order.push(instance.app_id.clone());
                guard.active.insert(
                    instance.app_id.clone(),
                    ActiveEntry {
                        instance: instance.clone(),
                        creator: caller_tab_id
                            .and_then(|id| mux.get_tab(id))
                            .map(AppCreator::from_tab),
                        ephemeral_dir,
                        backend: managed_backend,
                        backend_base_dir,
                        granted_library_roots: Vec::new(),
                        watch_generation: 1,
                    },
                );
                drop(guard);
                drop(mux);
                self.persist_app(svc, &instance.app_id);
                Ok(())
            },
        );
        self.publish_app_site(&app_id);
        committed
    }

    pub(crate) fn stop_backends_for_saved_dir(
        &self,
        slug: &str,
        saved_dir: &Path,
        extra_app_id: Option<&str>,
    ) {
        let canonical_saved = saved_dir.canonicalize().ok();
        let (matched_ids, backends): (Vec<String>, Vec<Arc<ManagedBackend>>) = {
            let mut guard = self.inner.lock();
            let mut ids = Vec::new();
            let mut backends = Vec::new();
            for (id, entry) in guard.active.iter_mut() {
                if !entry_matches_saved_dir(
                    id,
                    entry,
                    slug,
                    canonical_saved.as_deref(),
                    extra_app_id,
                ) {
                    continue;
                }
                entry.watch_generation = entry.watch_generation.saturating_add(1);
                ids.push(id.clone());
                if let Some(backend) = entry.backend.take() {
                    backends.push(backend);
                }
            }
            (ids, backends)
        };
        for id in &matched_ids {
            self.unregister_app_watch(id);
        }
        self.unregister_watches_under(saved_dir);
        for backend in backends {
            backend.stop();
        }
    }

    pub(crate) fn attach_backend_exit_listener(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        backend: &Arc<ManagedBackend>,
    ) {
        let inner = Arc::clone(&self.inner);
        let ui = Arc::clone(&svc.ui);
        let app_id = app_id.to_string();
        let backend_weak = Arc::downgrade(backend);
        backend.set_on_exit(Arc::new(move || {
            let Some(backend_ref) = backend_weak.upgrade() else {
                return;
            };
            let runtime = backend_ref.runtime_info();
            let updated_instance = {
                let mut guard = inner.lock();
                let Some(entry) = guard.active.get_mut(&app_id) else {
                    return;
                };
                if !entry
                    .backend
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &backend_ref))
                {
                    return;
                }
                entry.instance.backend_runtime = Some(runtime);
                entry.instance.clone()
            };
            ui.emit(
                "workspace-app-updated",
                json!({
                    "app_id": updated_instance.app_id,
                    "slug": updated_instance.slug,
                    "workspace_id": updated_instance.workspace_id,
                    "revision": updated_instance.revision,
                    "instance": updated_instance,
                }),
            );
            ui.emit(
                "workspace-apps-changed",
                json!({ "workspace_id": updated_instance.workspace_id }),
            );
        }));
    }

    pub fn recover_stopped_backends_for_saved_dir(
        &self,
        svc: &ServiceContext,
        slug: &str,
        saved_dir: &Path,
        extra_app_id: Option<&str>,
    ) {
        let canonical_saved = saved_dir.canonicalize().ok();
        let (candidates, watch_only): (
            Vec<(
                String,
                Option<String>,
                crate::service::workspace_apps::types::AppBackendSpec,
                Option<PathBuf>,
                Option<PathBuf>,
                ActiveAppInstance,
            )>,
            Vec<(String, WorkspaceAppSource)>,
        ) = {
            let guard = self.inner.lock();
            let mut candidates = Vec::new();
            let mut watch_only = Vec::new();
            for (id, entry) in &guard.active {
                if !entry_matches_saved_dir(
                    id,
                    entry,
                    slug,
                    canonical_saved.as_deref(),
                    extra_app_id,
                ) {
                    continue;
                }
                if entry.backend.is_some() {
                    continue;
                }
                let Some(spec) = entry.instance.backend.as_ref() else {
                    watch_only.push((id.clone(), entry.instance.source.clone()));
                    continue;
                };
                let app_dir = match &entry.instance.source {
                    WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
                    WorkspaceAppSource::Backend => entry
                        .backend_base_dir
                        .clone()
                        .or_else(|| Some(saved_dir.to_path_buf())),
                    WorkspaceAppSource::Url { .. }
                    | WorkspaceAppSource::Builtin { .. }
                    | WorkspaceAppSource::Core { .. }
                    | WorkspaceAppSource::Surface { .. } => None,
                };
                candidates.push((
                    id.clone(),
                    entry.instance.slug.clone(),
                    spec.clone(),
                    app_dir,
                    entry.backend_base_dir.clone(),
                    entry.instance.clone(),
                ));
            }
            (candidates, watch_only)
        };

        for (id, source) in watch_only {
            self.sync_app_watch(svc, &id, &source);
        }

        let apps_paths = AppsPaths::from_service(svc);
        let mut touched_workspaces: Vec<String> = Vec::new();
        for (id, inst_slug, spec, app_dir, fallback_base, snapshot) in candidates {
            let team_ids = match scope::active_app_team_ids(
                svc,
                &snapshot,
                &snapshot.scope,
                snapshot.controller_tab_id.as_deref(),
            ) {
                Ok(ids) => ids,
                Err(error) => {
                    log::warn!("[workspace-apps] cannot recover backend for '{id}': {error}");
                    continue;
                }
            };
            let identities = match scope::capture_app_team_identities(svc, &team_ids) {
                Ok(identities) => identities,
                Err(error) => {
                    log::warn!("[workspace-apps] cannot recover backend for '{id}': {error}");
                    continue;
                }
            };
            match start_backend_for_app(
                &spec,
                &id,
                inst_slug.as_deref(),
                app_dir.as_deref(),
                fallback_base.as_deref(),
                apps_paths.root(),
                Some(&snapshot.serve_url),
            ) {
                Ok((new_backend, resolved_base)) => {
                    let runtime = new_backend.runtime_info();
                    let updated =
                        scope::with_app_lifecycle_commit(svc, &identities, None, None, || {
                            let mux = svc.mux.read();
                            if scope::active_app_team_ids_locked(
                                &mux,
                                &snapshot,
                                &snapshot.scope,
                                snapshot.controller_tab_id.as_deref(),
                            )? != team_ids
                            {
                                return Err(WorkspaceAppError::Forbidden(
                                    "App Team admission changed".into(),
                                ));
                            }
                            let mut guard = self.inner.lock();
                            let entry = guard.active.get_mut(&id).ok_or_else(|| {
                                WorkspaceAppError::NotFound(format!("App '{id}' not found"))
                            })?;
                            if entry.instance != snapshot || entry.backend.is_some() {
                                return Err(WorkspaceAppError::Forbidden("App changed".into()));
                            }
                            entry.backend = Some(Arc::clone(&new_backend));
                            entry.backend_base_dir = Some(resolved_base);
                            entry.instance.backend_runtime = Some(runtime);
                            let updated = entry.instance.clone();
                            drop(guard);
                            drop(mux);
                            self.persist_app(svc, &id);
                            Ok(updated)
                        });
                    if let Ok(mut inst) = updated {
                        self.attach_backend_exit_listener(svc, &id, &new_backend);
                        self.sync_app_watch(svc, &id, &inst.source);
                        refresh_controller_title(svc, &mut inst);
                        if !touched_workspaces.contains(&inst.workspace_id) {
                            touched_workspaces.push(inst.workspace_id.clone());
                        }
                        emit_app_updated(svc, &inst);
                    } else {
                        new_backend.stop();
                        log::warn!("[workspace-apps] backend recovery admission failed for '{id}'");
                    }
                }
                Err(err) => {
                    log::warn!(
                        "[workspace-apps] failed to restart backend for '{id}' after failed save: {err}"
                    );
                    if let Ok(updated) =
                        self.commit_active_update(svc, None, &id, &snapshot, |instance| {
                            instance.backend_runtime = Some(AppBackendRuntimeInfo {
                                status: AppBackendStatus::Failed,
                                requirement: None,
                                port: None,
                                exit_code: None,
                                error: Some(err.to_string()),
                            });
                        })
                    {
                        if !touched_workspaces.contains(&updated.workspace_id) {
                            touched_workspaces.push(updated.workspace_id);
                        }
                    }
                }
            }
        }
        for ws_id in touched_workspaces {
            emit_apps_changed(svc, &ws_id);
        }
    }

    pub fn close_team_apps(&self, svc: &ServiceContext, team_id: &str) {
        let team_id = team_id.trim();
        if team_id.is_empty() {
            return;
        }
        if let Err(error) = svc.with_app_root_read(|| self.close_team_apps_under_root(svc, team_id))
        {
            log::warn!("[workspace-apps] Team {team_id} app cleanup failed: {error}");
        }
    }

    fn close_team_apps_under_root(&self, svc: &ServiceContext, team_id: &str) {
        let target_scope = AppScope::Team {
            team_id: team_id.to_string(),
        };
        let mut touched_workspaces: Vec<String> = Vec::new();

        let closed = self.take_active_instances(|entry| entry.instance.scope == target_scope);
        for entry in closed {
            self.finish_active_close(svc, entry);
        }
        let apps_paths = AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();

        if let Err(error) = super::super::scope_visibility::remove_team_scopes(apps_root, team_id) {
            log::warn!("[workspace-apps] Team {team_id} visibility cleanup failed: {error}");
        }

        let mut cleared_bundle_slugs: Vec<String> = Vec::new();
        for saved in store::list_all_saved_apps(apps_root) {
            let was_bundled = saved.bundled_by_team.as_deref() == Some(team_id);
            let has_scope =
                saved.scope == target_scope || saved.installed_scopes.contains(&target_scope);
            if !was_bundled && !has_scope {
                continue;
            }
            let Ok((dir, mut manifest)) =
                store::load_saved_app_with_dir(apps_root, &saved.slug, Some(&saved.workspace_id))
            else {
                continue;
            };
            if manifest.scope != target_scope
                && !manifest.installed_scopes.contains(&manifest.scope)
            {
                manifest.installed_scopes.push(manifest.scope.clone());
            }
            manifest.installed_scopes.retain(|s| s != &target_scope);

            if was_bundled && manifest.installed_scopes.is_empty() {
                if let Err(err) = store::delete_saved_app_by_slug(
                    apps_root,
                    &manifest.slug,
                    Some(&manifest.workspace_id),
                ) {
                    log::warn!(
                        "[workspace-apps] failed to delete team-bundled app '{}': {err}",
                        manifest.slug
                    );
                    continue;
                }
            } else {
                if manifest.scope == target_scope {
                    manifest.scope = manifest
                        .installed_scopes
                        .first()
                        .cloned()
                        .unwrap_or(AppScope::General);
                }
                if manifest.installed_scopes.is_empty() {
                    manifest.installed_scopes.push(manifest.scope.clone());
                }
                if was_bundled {
                    manifest.bundled_by_team = None;
                    cleared_bundle_slugs.push(manifest.slug.clone());
                }
                manifest.updated_at = now_epoch_ms();
                if let Err(err) = store::write_manifest(&dir, &manifest) {
                    log::warn!(
                        "[workspace-apps] failed to update saved app '{}' on team close: {err}",
                        manifest.slug
                    );
                    continue;
                }
            }
            if !touched_workspaces.contains(&manifest.workspace_id) {
                touched_workspaces.push(manifest.workspace_id);
            }
        }

        if !cleared_bundle_slugs.is_empty() {
            let updated_ids: Vec<String> = {
                let mut guard = self.inner.lock();
                let mut ids = Vec::new();
                for (id, entry) in guard.active.iter_mut() {
                    if entry.instance.bundled_by_team.as_deref() == Some(team_id)
                        && entry
                            .instance
                            .slug
                            .as_deref()
                            .is_some_and(|slug| cleared_bundle_slugs.iter().any(|s| s == slug))
                    {
                        entry.instance.bundled_by_team = None;
                        ids.push(id.clone());
                    }
                }
                ids
            };
            for id in &updated_ids {
                self.persist_app(svc, id);
            }
        }

        for ws_id in touched_workspaces {
            emit_apps_changed(svc, &ws_id);
        }
        crate::service::workspace_apps::mem_index::refresh(svc);
    }

    pub(crate) fn resolve_save_source(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        current: &ActiveAppInstance,
        watch_path: Option<String>,
        allowed_saved_dir: Option<&Path>,
    ) -> Result<WorkspaceAppSource, WorkspaceAppError> {
        let Some(raw_watch) = watch_path else {
            return Ok(current.source.clone());
        };
        let WorkspaceAppSource::Url { url, .. } = &current.source else {
            return Err(WorkspaceAppError::BadRequest(
                "watch_path is only supported for 'url' app sources".into(),
            ));
        };
        let (caller_tab_cwd, workspace_cwd) = {
            let mux = svc.mux.read();
            let tab_cwd = caller_tab_id.and_then(|id| mux.get_tab(id).and_then(|t| t.cwd.clone()));
            let ws_cwd = mux
                .get_workspace(&current.workspace_id)
                .and_then(|w| w.cwd.clone());
            (tab_cwd, ws_cwd)
        };
        let fallback_base = caller_tab_cwd
            .as_deref()
            .or(workspace_cwd.as_deref())
            .map(PathBuf::from);
        let canonical = watch::resolve_watch_path_dir(&raw_watch, fallback_base.as_deref())?;
        if let Some(tab_id) = caller_tab_id {
            let apps_paths = AppsPaths::from_service(svc);
            let is_ephemeral = store::is_ephemeral_app_dir(apps_paths.root(), &canonical);
            let target = scope::ResolvedTarget {
                scope: current.scope.clone(),
                workspace_id: current.workspace_id.clone(),
                controller_tab_id: current.controller_tab_id.clone(),
                controller_tab_title: current.controller_tab_title.clone(),
                caller_tab_cwd,
                workspace_cwd,
            };
            self.authorize_agent_dir(
                svc,
                &svc.agent_pad_data_dir,
                tab_id,
                &target,
                &canonical,
                is_ephemeral,
                allowed_saved_dir,
            )?;
        }
        Ok(WorkspaceAppSource::Url {
            url: url.clone(),
            watch_path: Some(clean_display_path(&canonical)),
        })
    }

    pub(super) fn stop_capture_for_closed_builtin(
        &self,
        svc: &ServiceContext,
        instance: &ActiveAppInstance,
    ) {
        if !builtin_apps::is_singleton_source(&instance.source) {
            return;
        }
        if let AppScope::Tab { tab_id } = &instance.scope {
            svc.live_capture_sessions().cancel_owner(tab_id);
        }
    }

    pub fn reconcile_plugin_bundled_apps(
        &self,
        svc: &ServiceContext,
        plugin_id: &str,
        removed: bool,
    ) {
        let live_slugs: std::collections::HashSet<String> = if removed {
            std::collections::HashSet::new()
        } else {
            svc.try_ext::<codeterm_plugin::bundled_apps::BundledAppRegistryHandle>()
                .and_then(|registry| registry.get(plugin_id))
                .map(|apps| apps.iter().map(|app| app.slug.clone()).collect())
                .unwrap_or_default()
        };

        let candidates: Vec<(String, String)> = {
            let guard = self.inner.lock();
            guard
                .active
                .values()
                .filter_map(|entry| {
                    let instance = &entry.instance;
                    let slug = instance.slug.as_ref()?;
                    (instance.core
                        && instance.forked_from.is_none()
                        && (instance.bundled_by_plugin.as_deref() == Some(plugin_id)
                            || live_slugs.contains(slug)))
                    .then(|| (instance.app_id.clone(), slug.clone()))
                })
                .collect()
        };
        let mut retained_core = std::collections::HashSet::new();
        for (id, slug) in candidates {
            retained_core.insert(id.clone());
            let mut selected = super::super::fork::find_bundled_or_fork(svc, &slug);
            if removed
                && selected
                    .as_ref()
                    .is_some_and(|(_, saved)| saved.bundled_by_plugin.as_deref() == Some(plugin_id))
            {
                selected = super::super::core_apps::find_core_catalog_entry(svc, &slug)
                    .map(|(saved, _)| (std::path::PathBuf::new(), saved));
            }
            if let Some((dir, mut saved)) = selected {
                let paths = super::super::paths::AppsPaths::from_service(svc);
                super::super::source_override::apply(paths.root(), &mut saved);
                if let Err(error) = self.fan_out_upgrade_instances(svc, &saved, &dir, &[id], None) {
                    log::warn!("[workspace-apps] cannot reconcile core app '{slug}': {error}");
                }
            }
        }

        let (closed_ids, removed_backends): (Vec<String>, Vec<Arc<ManagedBackend>>) = {
            let mut guard = self.inner.lock();
            let to_close: Vec<String> = guard
                .active
                .iter()
                .filter_map(|(id, entry)| {
                    if entry.instance.bundled_by_plugin.as_deref() != Some(plugin_id)
                        || retained_core.contains(id)
                    {
                        return None;
                    }
                    let still_bundled = !removed
                        && entry
                            .instance
                            .slug
                            .as_deref()
                            .is_some_and(|slug| live_slugs.contains(slug));
                    (!still_bundled).then(|| id.clone())
                })
                .collect();
            let mut backends = Vec::new();
            for id in &to_close {
                if let Some(entry) = guard.active.remove(id) {
                    if let Some(backend) = entry.backend {
                        backends.push(backend);
                    }
                }
                guard.order.retain(|item| item != id);
            }
            (to_close, backends)
        };

        for id in &closed_ids {
            self.inspect.clear_app(id);
            self.unregister_app_watch(id);
        }
        for backend in removed_backends {
            backend.stop();
        }
        for id in &closed_ids {
            self.persist_delete(svc, id);
            self.release_app_site(id);
        }
        emit_apps_changed(svc, "");
        crate::service::workspace_apps::mem_index::refresh(svc);
    }

    pub fn backend_logs(
        &self,
        app_id: &str,
        tail: usize,
    ) -> Result<Vec<String>, WorkspaceAppError> {
        let backend = {
            let guard = self.inner.lock();
            let entry = guard
                .active
                .get(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.backend.clone()
        };
        Ok(backend.map(|b| b.tail_logs(tail)).unwrap_or_default())
    }

    pub fn backend_logs_for_caller(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        tail: usize,
    ) -> Result<WorkspaceAppBackendLogsResponse, WorkspaceAppError> {
        surface_apps::reject_if_surface_app(svc, app_id)?;
        let (instance, backend) = {
            let guard = self.inner.lock();
            let entry = guard
                .active
                .get(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            (entry.instance.clone(), entry.backend.clone())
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
        let status = backend
            .as_ref()
            .map(|b| b.runtime_info())
            .or(instance.backend_runtime);
        let lines = backend.map(|b| b.tail_logs(tail)).unwrap_or_default();
        Ok(WorkspaceAppBackendLogsResponse {
            app_id: instance.app_id,
            status,
            lines,
        })
    }
}

fn scoped_controller(instance: &ActiveAppInstance) -> Option<&str> {
    instance
        .controller_tab_id
        .as_deref()
        .or(match &instance.scope {
            AppScope::Tab { tab_id } => Some(tab_id.as_str()),
            _ => None,
        })
}

fn stop_owner_tab(entry: &ActiveEntry) -> Option<&str> {
    entry
        .creator
        .as_ref()
        .map(|creator| creator.tab_id.as_str())
        .or_else(|| scoped_controller(&entry.instance))
}

fn orphaned_controller_team(
    svc: &ServiceContext,
    caller: &str,
    instance: &ActiveAppInstance,
) -> Option<String> {
    let owner = scoped_controller(instance)?;
    let history = {
        let mux = svc.mux.read();
        if mux.get_tab(owner).is_some() || !mux.get_tab(caller)?.has_team_authority() {
            return None;
        }
        mux.closed_transcripts()
    };
    history
        .by_tab(owner)
        .ok()
        .flatten()
        .filter(|record| record.tab_id == owner)?
        .team_id
}

pub(super) fn can_stop_instance(
    mux: &crate::multiplexer::state::MultiplexerState,
    caller_tab_id: Option<&str>,
    entry: &ActiveEntry,
    legacy_team: Option<&str>,
) -> bool {
    let Some(caller_id) = caller_tab_id else {
        return true;
    };
    let Some(caller) = mux.get_tab(caller_id) else {
        return false;
    };
    let instance = &entry.instance;
    let is_general = scope::is_general_tab(mux, caller_id);
    if matches!(instance.scope, AppScope::General) && is_general {
        return true;
    }
    let Some(owner_id) = stop_owner_tab(entry) else {
        return scope::has_full_control_locked(mux, Some(caller_id), instance);
    };
    if mux.get_tab(owner_id).is_some() {
        return caller_id == owner_id;
    }

    let owner_team = match &entry.creator {
        Some(creator) => creator.team_id.as_deref(),
        None => legacy_team.or(match &instance.scope {
            AppScope::Team { team_id } => Some(team_id.as_str()),
            _ => instance.bundled_by_team.as_deref(),
        }),
    };
    scope::can_manage_orphaned_app(
        is_general,
        owner_team.filter(|id| mux.get_team(id).is_some()),
        caller.team_id.as_deref(),
        caller.has_team_authority(),
    )
}

pub(super) fn scope_should_close(
    scope: &AppScope,
    ended: &[String],
    tab_exists: impl FnOnce(&str) -> bool,
) -> bool {
    matches!(scope, AppScope::Tab { tab_id } if ended.contains(tab_id) || !tab_exists(tab_id))
}

pub(in super::super) fn scope_can_register(
    scope: &AppScope,
    tab_exists: impl FnOnce(&str) -> bool,
) -> bool {
    match scope {
        AppScope::Tab { tab_id } => tab_exists(tab_id),
        _ => true,
    }
}
