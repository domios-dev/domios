use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;

use super::backend::start_backend_for_app;
use super::builtin_apps;
use super::core_apps;
use super::paths::AppsPaths;
use super::plugin_apps;
use super::registry::{
    check_control, controlled_by_another_tab, emit_app_message, emit_app_state, emit_app_updated,
    emit_apps_changed, now_epoch_ms, refresh_controller_title, ActiveEntry, WorkspaceAppsRegistry,
};
use super::scope;
use super::store;
use super::surface_apps;
use super::types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendSpec, AppBackendStatus, AppCliSpec,
    AppEmbedSpec, BindWorkspaceAppRequest, InstallWorkspaceAppRequest, SaveWorkspaceAppRequest,
    SaveWorkspaceAppResponse, SavedWorkspaceApp, SetWorkspaceAppOpenHandlesRequest,
    UninstallWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppSource, WorkspaceAppStateResponse,
    WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    normalize_bundled_by_team, normalize_title, validate_backend_spec, validate_cli_spec,
    validate_embeds, validate_open_handles, validate_opens, validate_optional_skill,
    validate_post_handle, validate_required_description, validate_required_icon, validate_slug,
    validate_when,
};
use crate::service::ServiceContext;

pub(super) struct OpenSaveUpgradeParams {
    pub(super) is_agent_caller: bool,
    pub(super) target: scope::ResolvedTarget,
    pub(super) new_app_id: String,
    pub(super) slug: String,
    pub(super) title: String,
    pub(super) description: String,
    pub(super) icon: String,
    pub(super) bundled_by_team: Option<String>,
    pub(super) open_handles: Vec<String>,
    pub(super) opens: Option<Vec<String>>,
    pub(super) embeds: Option<Vec<AppEmbedSpec>>,
    pub(super) when: Option<Vec<String>>,
    pub(super) cli: Option<AppCliSpec>,
    pub(super) skill: Option<String>,
    pub(super) source: WorkspaceAppSource,
    pub(super) backend_spec: Option<AppBackendSpec>,
    pub(super) created_temp_ephemeral: Option<PathBuf>,
    pub(super) backend_fallback_dir: Option<PathBuf>,
}

impl WorkspaceAppsRegistry {
    fn serve_url_for_source(
        &self,
        svc: &ServiceContext,
        app_id: &str,
        source: &WorkspaceAppSource,
    ) -> Result<String, WorkspaceAppError> {
        match source {
            WorkspaceAppSource::Dir { entry, .. } => {
                let port = self.ensure_server_port(svc)?;
                Ok(format!("http://127.0.0.1:{port}/apps/{app_id}/{entry}"))
            }
            WorkspaceAppSource::Backend => {
                let port = self.ensure_server_port(svc)?;
                Ok(format!("http://127.0.0.1:{port}/apps/{app_id}/"))
            }
            WorkspaceAppSource::Builtin { .. } => {
                let port = self.ensure_server_port(svc)?;
                Ok(format!("http://127.0.0.1:{port}/apps/{app_id}/index.html"))
            }
            WorkspaceAppSource::Core { entry, .. } => {
                let port = self.ensure_server_port(svc)?;
                Ok(format!("http://127.0.0.1:{port}/apps/{app_id}/{entry}"))
            }
            WorkspaceAppSource::Url { url, .. } => Ok(url.clone()),
            WorkspaceAppSource::Surface { .. } => Ok(String::new()),
        }
    }

    pub(super) fn fan_out_upgrade_instances(
        &self,
        svc: &ServiceContext,
        saved_app: &SavedWorkspaceApp,
        saved_dir: &Path,
        target_app_ids: &[String],
        primary_app_id: Option<&str>,
    ) -> Result<Vec<ActiveAppInstance>, WorkspaceAppError> {
        let apps_paths = AppsPaths::from_service(svc);
        let mut updated_instances = Vec::with_capacity(target_app_ids.len());
        let mut touched_workspaces: Vec<String> = Vec::new();
        let mut primary_error: Option<WorkspaceAppError> = None;

        for id in target_app_ids {
            let new_serve_url = self.serve_url_for_source(svc, id, &saved_app.source)?;
            let base_dir = match &saved_app.source {
                WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
                WorkspaceAppSource::Backend => Some(saved_dir.to_path_buf()),
                WorkspaceAppSource::Url { .. }
                | WorkspaceAppSource::Builtin { .. }
                | WorkspaceAppSource::Core { .. }
                | WorkspaceAppSource::Surface { .. } => None,
            };

            let (old_backend, old_ephemeral, fallback_base) = {
                let mut guard = self.inner.lock();
                let Some(entry) = guard.active.get_mut(id) else {
                    continue;
                };
                entry.instance.saved = true;
                entry.instance.slug = Some(saved_app.slug.clone());
                entry.instance.title = saved_app.title.clone();
                entry.instance.description = saved_app.description.clone();
                entry.instance.icon = saved_app.icon.clone();
                entry.instance.open_handles = saved_app.open_handles.clone();
                entry.instance.opens = saved_app.opens.clone();
                entry.instance.embeds = saved_app.embeds.clone();
                entry.instance.when = saved_app.when.clone();
                entry.instance.cli = saved_app.cli.clone();
                entry.instance.skill = saved_app.skill.clone();
                entry.instance.forked_from = saved_app.forked_from.clone();
                entry.instance.core = saved_app.core;
                entry.instance.audience = saved_app.audience;
                entry.instance.bundled_by_team = saved_app.bundled_by_team.clone();
                entry.instance.source = saved_app.source.clone();
                entry.instance.backend = saved_app.backend.clone();
                entry.instance.serve_url = new_serve_url;
                entry.instance.revision = entry.instance.revision.saturating_add(1);
                entry.watch_generation = entry.watch_generation.saturating_add(1);
                let prev_fallback = entry.backend_base_dir.clone();
                if saved_app.backend.is_none() {
                    entry.instance.backend_runtime = None;
                    entry.backend_base_dir = base_dir.clone();
                }
                let old_backend = entry.backend.take();
                let old_ephemeral = entry.ephemeral_dir.take();
                (old_backend, old_ephemeral, prev_fallback)
            };

            self.unregister_app_watch(id);
            if let Some(old) = old_backend {
                old.stop();
            }
            if let Some(old_dir) = old_ephemeral {
                store::cleanup_ephemeral_dir(apps_paths.root(), &old_dir);
            }

            if let Some(spec) = saved_app.backend.as_ref() {
                match start_backend_for_app(
                    spec,
                    id,
                    Some(&saved_app.slug),
                    base_dir.as_deref(),
                    fallback_base.as_deref(),
                    apps_paths.root(),
                ) {
                    Ok((new_backend, resolved_base)) => {
                        let runtime = new_backend.runtime_info();
                        let attached = {
                            let mut guard = self.inner.lock();
                            if let Some(entry) = guard.active.get_mut(id) {
                                entry.backend = Some(Arc::clone(&new_backend));
                                entry.backend_base_dir = Some(resolved_base);
                                entry.instance.backend_runtime = Some(runtime);
                                true
                            } else {
                                false
                            }
                        };
                        if attached {
                            self.attach_backend_exit_listener(svc, id, &new_backend);
                        } else {
                            new_backend.stop();
                        }
                    }
                    Err(err) => {
                        let mut guard = self.inner.lock();
                        if let Some(entry) = guard.active.get_mut(id) {
                            entry.instance.backend_runtime = Some(AppBackendRuntimeInfo {
                                status: AppBackendStatus::Failed,
                                port: None,
                                exit_code: None,
                                error: Some(err.to_string()),
                            });
                        }
                        if primary_app_id == Some(id.as_str()) {
                            primary_error = Some(err);
                        }
                    }
                }
            }

            let maybe_instance = {
                let guard = self.inner.lock();
                guard.active.get(id).map(|entry| entry.instance.clone())
            };
            if let Some(mut inst) = maybe_instance {
                self.sync_app_watch(svc, id, &inst.source);
                refresh_controller_title(svc, &mut inst);
                if !touched_workspaces.contains(&inst.workspace_id) {
                    touched_workspaces.push(inst.workspace_id.clone());
                }
                emit_app_updated(svc, &inst);
                self.persist_app(svc, id);
                updated_instances.push(inst);
            }
        }

        for ws_id in &touched_workspaces {
            emit_apps_changed(svc, ws_id);
        }

        if let Some(err) = primary_error {
            return Err(err);
        }
        Ok(updated_instances)
    }

    pub(super) fn open_and_save_upgrade(
        &self,
        svc: &ServiceContext,
        params: OpenSaveUpgradeParams,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let OpenSaveUpgradeParams {
            is_agent_caller,
            target,
            new_app_id,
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
            backend_fallback_dir,
        } = params;
        let apps_paths = AppsPaths::from_service(svc);
        let data_dir = apps_paths.root();
        if let Err(err) = core_apps::forbid_protected_mutation(svc, &slug, "overwrite") {
            if let Some(temp_dir) = &created_temp_ephemeral {
                store::cleanup_ephemeral_dir(data_dir, temp_dir);
            }
            return Err(err);
        }
        if let Some(team_id) = bundled_by_team.as_deref() {
            if !scope::scope_matches_team(svc, &target.scope, team_id) {
                if let Some(temp_dir) = &created_temp_ephemeral {
                    store::cleanup_ephemeral_dir(data_dir, temp_dir);
                }
                return Err(WorkspaceAppError::Forbidden(
                    "bundled_by_team must match the target team scope".into(),
                ));
            }
        }
        let now = now_epoch_ms();
        let existing =
            store::load_saved_app_by_slug(data_dir, &slug, Some(&target.workspace_id)).ok();
        if let Some(app) = existing.as_ref() {
            if !scope::scope_controls_saved_app(svc, &target.scope, app) {
                if let Some(temp_dir) = &created_temp_ephemeral {
                    store::cleanup_ephemeral_dir(data_dir, temp_dir);
                }
                return Err(WorkspaceAppError::Forbidden(format!(
                    "Cannot overwrite saved app '{slug}' owned by another scope or team"
                )));
            }
            if is_agent_caller {
                if let Some(owner_team) = app.bundled_by_team.as_deref() {
                    if let Some(temp_dir) = &created_temp_ephemeral {
                        store::cleanup_ephemeral_dir(data_dir, temp_dir);
                    }
                    return Err(WorkspaceAppError::AppBundledWithTeam {
                        bundled_by_team: owner_team.to_string(),
                        message: format!(
                            "App '{slug}' is bundled with a team and is read-only; fork it first with `domios app fork {slug}`."
                        ),
                    });
                }
            }
        }
        let inherited_imported_from = existing.as_ref().and_then(|a| a.imported_from.clone());
        let inherited_embeds = existing
            .as_ref()
            .map(|a| a.embeds.clone())
            .unwrap_or_default();
        let (
            saved_id,
            created_at,
            saved_scope,
            mut installed_scopes,
            inherited_bundle,
            inherited_opens,
            inherited_when,
            inherited_cli,
            inherited_skill,
            inherited_forked_from,
            next_revision,
        ) = match existing {
            Some(app) => {
                let mut scopes = app.installed_scopes;
                if !scopes.contains(&app.scope) {
                    scopes.push(app.scope.clone());
                }
                (
                    app.id,
                    app.created_at,
                    app.scope,
                    scopes,
                    app.bundled_by_team,
                    app.opens,
                    app.when,
                    app.cli,
                    app.skill,
                    app.forked_from,
                    app.revision.max(1).saturating_add(1),
                )
            }
            None => (
                new_app_id.clone(),
                now,
                target.scope.clone(),
                Vec::new(),
                None,
                Vec::new(),
                Vec::new(),
                None,
                None,
                None,
                1,
            ),
        };
        if !installed_scopes.contains(&target.scope) {
            installed_scopes.push(target.scope.clone());
        }
        let final_bundled = bundled_by_team.or(inherited_bundle);
        let final_opens = opens.unwrap_or(inherited_opens);
        let final_embeds = embeds.unwrap_or(inherited_embeds);
        let final_when = when.unwrap_or(inherited_when);
        let final_cli = cli.or(inherited_cli);
        let final_skill = skill.or(inherited_skill);

        let base_manifest = SavedWorkspaceApp {
            id: saved_id,
            slug: slug.clone(),
            workspace_id: target.workspace_id.clone(),
            scope: saved_scope,
            installed_scopes,
            bundled_by_team: final_bundled.clone(),
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            core: false,
            audience: None,
            title: title.clone(),
            description: description.clone(),
            icon: icon.clone(),
            open_handles: open_handles.clone(),
            opens: final_opens,
            embeds: final_embeds,
            when: final_when,
            cli: final_cli,
            skill: final_skill,
            forked_from: inherited_forked_from,
            imported_from: inherited_imported_from,
            revision: next_revision,
            source: source.clone(),
            backend: backend_spec.clone(),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at,
            updated_at: now,
        };

        let saved_dir = store::global_saved_app_dir(data_dir, &slug)?;
        let persist_result = match &source {
            WorkspaceAppSource::Dir { path, entry } => store::save_dir_app_with_hooks(
                data_dir,
                Path::new(path),
                entry,
                base_manifest,
                || self.stop_backends_for_saved_dir(&slug, &saved_dir, None),
                || self.recover_stopped_backends_for_saved_dir(svc, &slug, &saved_dir, None),
            )
            .map(|(_, saved)| saved),
            WorkspaceAppSource::Url { .. }
            | WorkspaceAppSource::Backend
            | WorkspaceAppSource::Builtin { .. }
            | WorkspaceAppSource::Core { .. }
            | WorkspaceAppSource::Surface { .. } => {
                self.stop_backends_for_saved_dir(&slug, &saved_dir, None);
                store::save_url_app(data_dir, base_manifest)
            }
        };
        if let Some(temp_dir) = &created_temp_ephemeral {
            store::cleanup_ephemeral_dir(data_dir, temp_dir);
        }
        let saved_app = persist_result?;

        let (matching_ids, primary_in_scope) = {
            let guard = self.inner.lock();
            let mut ids = Vec::new();
            let mut primary = None;
            for id in &guard.order {
                let Some(entry) = guard.active.get(id) else {
                    continue;
                };
                if entry.instance.slug.as_deref() == Some(slug.as_str()) {
                    if primary.is_none() && entry.instance.scope == target.scope {
                        primary = Some(id.clone());
                    }
                    ids.push(id.clone());
                }
            }
            (ids, primary)
        };

        if let Some(primary_id) = primary_in_scope {
            let upgraded = self.fan_out_upgrade_instances(
                svc,
                &saved_app,
                &saved_dir,
                &matching_ids,
                Some(&primary_id),
            )?;
            if let Some(primary_inst) = upgraded.into_iter().find(|inst| inst.app_id == primary_id)
            {
                return Ok(primary_inst);
            }
            return Err(WorkspaceAppError::NotFound(format!(
                "App '{primary_id}' not found"
            )));
        }

        if !matching_ids.is_empty() {
            let _ =
                self.fan_out_upgrade_instances(svc, &saved_app, &saved_dir, &matching_ids, None);
        }

        let serve_url = self.serve_url_for_source(svc, &new_app_id, &saved_app.source)?;
        let app_dir_opt = match &saved_app.source {
            WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
            WorkspaceAppSource::Backend => Some(saved_dir),
            WorkspaceAppSource::Url { .. }
            | WorkspaceAppSource::Builtin { .. }
            | WorkspaceAppSource::Core { .. }
            | WorkspaceAppSource::Surface { .. } => None,
        };
        let (managed_backend, backend_base_dir) = if let Some(spec) = saved_app.backend.as_ref() {
            let (b, base) = start_backend_for_app(
                spec,
                &new_app_id,
                Some(&saved_app.slug),
                app_dir_opt.as_deref(),
                backend_fallback_dir.as_deref(),
                data_dir,
            )?;
            (Some(b), Some(base))
        } else {
            (None, app_dir_opt)
        };
        let backend_runtime = managed_backend.as_ref().map(|b| b.runtime_info());

        let instance = ActiveAppInstance {
            app_id: new_app_id.clone(),
            slug: Some(saved_app.slug),
            workspace_id: target.workspace_id.clone(),
            scope: target.scope,
            bundled_by_team: saved_app.bundled_by_team,
            bundled_by_plugin: saved_app.bundled_by_plugin,
            bundled_by_plugin_name: saved_app.bundled_by_plugin_name,
            core: saved_app.core,
            audience: saved_app.audience,
            title: saved_app.title,
            description: saved_app.description,
            icon: saved_app.icon,
            open_handles: saved_app.open_handles,
            opens: saved_app.opens,
            embeds: saved_app.embeds,
            when: saved_app.when,
            cli: saved_app.cli,
            skill: saved_app.skill,
            forked_from: saved_app.forked_from,
            saved: true,
            source: saved_app.source,
            backend: saved_app.backend,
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
            guard.order.push(new_app_id.clone());
            guard.active.insert(
                new_app_id.clone(),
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
            self.attach_backend_exit_listener(svc, &new_app_id, &backend);
        }
        self.sync_app_watch(svc, &new_app_id, &instance.source);

        self.persist_app(svc, &new_app_id);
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
        surface_apps::reject_if_surface_app(svc, app_id)?;
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
                .instance
                .clone()
        };
        let slug = if req.slug.trim().is_empty() {
            current.slug.clone().unwrap_or_default()
        } else {
            req.slug.trim().to_string()
        };
        validate_slug(&slug)?;
        core_apps::forbid_protected_mutation(svc, &slug, "overwrite")?;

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
        let requested_opens = req.opens.as_deref().map(validate_opens).transpose()?;
        let requested_embeds = req.embeds.as_deref().map(validate_embeds).transpose()?;
        let requested_when = req.when.as_deref().map(validate_when).transpose()?;
        let requested_cli = req.cli.as_ref().map(validate_cli_spec).transpose()?;
        let requested_skill = validate_optional_skill(req.skill)?;
        let bundled_by_team = match req.bundled_by_team {
            Some(team) => {
                let normalized = normalize_bundled_by_team(Some(team))?;
                scope::check_bundled_by_team_for_caller(svc, caller_tab_id, normalized.as_deref())?;
                normalized
            }
            None => {
                scope::check_bundled_by_team_for_caller(
                    svc,
                    caller_tab_id,
                    current.bundled_by_team.as_deref(),
                )?;
                current.bundled_by_team.clone()
            }
        };
        let backend = match req.backend {
            Some(spec) => Some(validate_backend_spec(&spec)?),
            None => current.backend.clone(),
        };
        if backend.is_some() && matches!(current.source, WorkspaceAppSource::Url { .. }) {
            return Err(WorkspaceAppError::BadRequest(
                "Managed backend cannot be combined with an external 'url' source".into(),
            ));
        }

        let now = now_epoch_ms();
        let apps_paths = AppsPaths::from_service(svc);
        let existing =
            store::load_saved_app_by_slug(apps_paths.root(), &slug, Some(&current.workspace_id))
                .ok();
        if let Some(app) = existing.as_ref() {
            if !scope::caller_controls_saved_app(svc, caller_tab_id, app) {
                return Err(WorkspaceAppError::Forbidden(format!(
                    "Cannot overwrite saved app '{slug}' owned by another scope or team",
                )));
            }
            if caller_tab_id.is_some() {
                if let Some(owner_team) = app.bundled_by_team.as_deref() {
                    return Err(WorkspaceAppError::AppBundledWithTeam {
                        bundled_by_team: owner_team.to_string(),
                        message: format!(
                            "App '{slug}' is bundled with a team and is read-only; fork it first with `domios app fork {slug}`."
                        ),
                    });
                }
            }
        }
        let inherited_imported_from = existing.as_ref().and_then(|a| a.imported_from.clone());
        let inherited_embeds = existing
            .as_ref()
            .map(|a| a.embeds.clone())
            .unwrap_or_default();
        let (
            saved_id,
            created_at,
            saved_scope,
            mut installed_scopes,
            inherited_bundle,
            inherited_opens,
            inherited_when,
            inherited_cli,
            inherited_skill,
            inherited_forked_from,
            next_revision,
        ) = match existing {
            Some(app) => {
                let mut scopes = app.installed_scopes;
                if !scopes.contains(&app.scope) {
                    scopes.push(app.scope.clone());
                }
                (
                    app.id,
                    app.created_at,
                    app.scope,
                    scopes,
                    app.bundled_by_team,
                    app.opens,
                    app.when,
                    app.cli,
                    app.skill,
                    app.forked_from,
                    app.revision.max(1).saturating_add(1),
                )
            }
            None => (
                current.app_id.clone(),
                current.created_at,
                current.scope.clone(),
                Vec::new(),
                None,
                Vec::new(),
                Vec::new(),
                None,
                None,
                current.forked_from.clone(),
                1,
            ),
        };
        if !installed_scopes.contains(&current.scope) {
            installed_scopes.push(current.scope.clone());
        }
        let final_bundled = bundled_by_team.or(inherited_bundle);
        let opens = match requested_opens {
            Some(o) => o,
            None if !current.opens.is_empty() => current.opens.clone(),
            None => inherited_opens,
        };
        let embeds = requested_embeds
            .or_else(|| (!current.embeds.is_empty()).then(|| current.embeds.clone()))
            .unwrap_or(inherited_embeds);
        let when = match requested_when {
            Some(w) => w,
            None if !current.when.is_empty() => current.when.clone(),
            None => inherited_when,
        };
        let cli = requested_cli
            .or_else(|| current.cli.clone())
            .or(inherited_cli);
        let skill = requested_skill
            .or_else(|| current.skill.clone())
            .or(inherited_skill);

        let saved_dir = store::global_saved_app_dir(apps_paths.root(), &slug)?;
        let resolved_source = self.resolve_save_source(
            svc,
            caller_tab_id,
            &current,
            req.watch_path,
            Some(&saved_dir),
        )?;
        let base_manifest = SavedWorkspaceApp {
            id: saved_id,
            slug: slug.clone(),
            workspace_id: current.workspace_id.clone(),
            scope: saved_scope,
            installed_scopes,
            bundled_by_team: final_bundled,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            core: false,
            audience: None,
            title,
            description,
            icon,
            open_handles,
            opens,
            embeds,
            when,
            cli,
            skill,
            forked_from: inherited_forked_from,
            imported_from: inherited_imported_from,
            revision: next_revision,
            source: resolved_source,
            backend,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at,
            updated_at: now,
        };

        let saved_app = match &current.source {
            WorkspaceAppSource::Dir { path, entry } => {
                let (_, saved) = store::save_dir_app_with_hooks(
                    apps_paths.root(),
                    Path::new(path),
                    entry,
                    base_manifest,
                    || self.stop_backends_for_saved_dir(&slug, &saved_dir, Some(app_id)),
                    || {
                        self.recover_stopped_backends_for_saved_dir(
                            svc,
                            &slug,
                            &saved_dir,
                            Some(app_id),
                        )
                    },
                )?;
                saved
            }
            WorkspaceAppSource::Url { .. }
            | WorkspaceAppSource::Backend
            | WorkspaceAppSource::Builtin { .. }
            | WorkspaceAppSource::Core { .. }
            | WorkspaceAppSource::Surface { .. } => {
                self.stop_backends_for_saved_dir(&slug, &saved_dir, Some(app_id));
                store::save_url_app(apps_paths.root(), base_manifest)?
            }
        };

        let target_ids: Vec<String> = {
            let guard = self.inner.lock();
            let mut ids = vec![app_id.to_string()];
            for id in &guard.order {
                if id == app_id {
                    continue;
                }
                if let Some(entry) = guard.active.get(id) {
                    if entry.instance.slug.as_deref() == Some(slug.as_str()) {
                        ids.push(id.clone());
                    }
                }
            }
            ids
        };

        let upgraded =
            self.fan_out_upgrade_instances(svc, &saved_app, &saved_dir, &target_ids, Some(app_id))?;
        let updated_instance = upgraded
            .into_iter()
            .find(|inst| inst.app_id == app_id)
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;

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
        if let Some((saved, _)) = builtin_apps::find_builtin_app_by_slug(svc, &req.slug) {
            return Ok(saved);
        }
        if let Some(saved) = core_apps::find_core_app_by_slug(svc, &req.slug) {
            return Ok(saved);
        }
        if let Some((_, saved, _)) = plugin_apps::find_plugin_app_by_slug(svc, &req.slug) {
            if matches!(resolved_scope, super::types::AppScope::General) {
                return Ok(saved);
            }
            return Err(WorkspaceAppError::BadRequest(
                "Plugin-bundled apps are managed by their plugin and can be launched into any scope directly".into(),
            ));
        }
        if let Some(entry) = surface_apps::find_surface_app_by_slug(svc, &req.slug) {
            if matches!(resolved_scope, super::types::AppScope::General) {
                return Ok(entry.saved);
            }
            return Err(surface_apps::unsupported_surface_verb_error(
                &entry.plugin_id,
                &entry.saved.slug,
            ));
        }
        let (dir, mut saved) =
            store::load_saved_app_with_dir(AppsPaths::from_service(svc).root(), &req.slug, None)?;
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
        core_apps::forbid_protected_mutation(svc, &req.slug, "uninstall")?;
        let (dir, mut saved) =
            store::load_saved_app_with_dir(AppsPaths::from_service(svc).root(), &req.slug, None)?;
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
        surface_apps::reject_if_surface_app(svc, app_id)?;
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
            builtin_apps::validate_tab_only_bind(
                &current,
                &new_scope,
                guard
                    .active
                    .iter()
                    .map(|(id, e)| (id.as_str(), &e.instance)),
            )?;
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

        self.persist_app(svc, app_id);
        emit_app_updated(svc, &updated);
        emit_apps_changed(svc, &updated.workspace_id);
        if current.workspace_id != updated.workspace_id {
            emit_apps_changed(svc, &current.workspace_id);
        }
        Ok(updated)
    }

    pub fn set_handles(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: SetWorkspaceAppOpenHandlesRequest,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        surface_apps::reject_if_surface_app(svc, app_id)?;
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
        emit_app_updated(svc, &updated);
        self.persist_app(svc, app_id);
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
        surface_apps::reject_if_surface_app(svc, app_id)?;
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
        surface_apps::reject_if_surface_app(svc, app_id)?;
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

        self.persist_app(svc, app_id);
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
        if surface_apps::parse_surface_app_id(app_id).is_some() {
            return surface_apps::get_surface_app_state(svc, caller_tab_id, app_id);
        }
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
        surface_apps::reject_if_surface_app(svc, app_id)?;
        let current = {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        check_control(svc, caller_tab_id, &current)?;

        let (old_backend, base_dir) = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            let old_backend = entry.backend.take();
            let base_dir = match &entry.instance.source {
                WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
                _ => entry.backend_base_dir.clone(),
            };
            (old_backend, base_dir)
        };

        if let Some(old) = old_backend {
            old.stop();
        }

        let restarted = if let Some(spec) = current.backend.as_ref() {
            match start_backend_for_app(
                spec,
                app_id,
                current.slug.as_deref(),
                base_dir.as_deref(),
                None,
                AppsPaths::from_service(svc).root(),
            ) {
                Ok((backend, resolved_base)) => Some((backend, resolved_base)),
                Err(err) => {
                    let mut guard = self.inner.lock();
                    if let Some(entry) = guard.active.get_mut(app_id) {
                        entry.instance.backend_runtime = Some(AppBackendRuntimeInfo {
                            status: AppBackendStatus::Failed,
                            port: None,
                            exit_code: None,
                            error: Some(err.to_string()),
                        });
                    }
                    drop(guard);
                    emit_apps_changed(svc, &current.workspace_id);
                    return Err(err);
                }
            }
        } else {
            None
        };

        let backend_for_watch = restarted.as_ref().map(|(backend, _)| Arc::clone(backend));
        let mut updated = {
            let mut guard = self.inner.lock();
            let Some(entry) = guard.active.get_mut(app_id) else {
                drop(guard);
                if let Some((backend, _)) = restarted {
                    backend.stop();
                }
                return Err(WorkspaceAppError::NotFound(format!(
                    "App '{app_id}' not found"
                )));
            };
            if let Some((backend, resolved_base)) = restarted {
                entry.instance.backend_runtime = Some(backend.runtime_info());
                entry.backend = Some(backend);
                entry.backend_base_dir = Some(resolved_base);
            }
            entry.instance.revision = entry.instance.revision.saturating_add(1);
            entry.instance.clone()
        };
        if let Some(backend) = backend_for_watch {
            self.attach_backend_exit_listener(svc, app_id, &backend);
        }
        refresh_controller_title(svc, &mut updated);
        emit_app_updated(svc, &updated);
        self.persist_app(svc, app_id);
        emit_apps_changed(svc, &updated.workspace_id);
        Ok(updated)
    }
}
