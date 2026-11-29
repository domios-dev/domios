use std::path::{Path, PathBuf};

use serde_json::Value;

use super::backend::start_backend_for_app;
use super::registry::{
    check_control, controlled_by_another_tab, emit_app_message, emit_app_state, emit_apps_changed,
    now_epoch_ms, refresh_controller_title, WorkspaceAppsRegistry,
};
use super::scope;
use super::store;
use super::types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendStatus, BindWorkspaceAppRequest,
    InstallWorkspaceAppRequest, SaveWorkspaceAppRequest, SaveWorkspaceAppResponse,
    SavedWorkspaceApp, SetWorkspaceAppHandlesRequest, UninstallWorkspaceAppRequest,
    WorkspaceAppBackendLogsResponse, WorkspaceAppError, WorkspaceAppSource,
    WorkspaceAppStateResponse, WORKSPACE_APP_PROTOCOL_VERSION,
};
use super::validation::{
    normalize_bundled_by_team, normalize_title, validate_backend_spec, validate_open_handles,
    validate_post_handle, validate_required_description, validate_required_icon, validate_slug,
};
use crate::service::ServiceContext;

impl WorkspaceAppsRegistry {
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
        let backend = match req.backend {
            Some(spec) => Some(validate_backend_spec(&spec)?),
            None => current.backend.clone(),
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
            backend: backend.clone(),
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
            WorkspaceAppSource::Url { .. } | WorkspaceAppSource::Backend => {
                store::save_url_app(&svc.agent_pad_data_dir, base_manifest)?
            }
        };

        let (mut updated_instance, old_ephemeral, old_backend_for_restart) = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            entry.instance.saved = true;
            entry.instance.slug = Some(req.slug.clone());
            entry.instance.title = title;
            entry.instance.description = description;
            entry.instance.icon = icon;
            entry.instance.open_handles = open_handles;
            entry.instance.bundled_by_team = final_bundled;
            entry.instance.source = saved_app.source.clone();
            entry.instance.backend = saved_app.backend.clone();
            entry.instance.revision = entry.instance.revision.saturating_add(1);
            let old_ephemeral = entry.ephemeral_dir.take();
            let restart_old = if old_ephemeral.is_some() && entry.backend.is_some() {
                entry.backend.take()
            } else {
                None
            };
            (entry.instance.clone(), old_ephemeral, restart_old)
        };

        // Stop old backend before deleting ephemeral dir so Windows releases directory handles.
        if let Some(old_backend) = old_backend_for_restart {
            old_backend.stop();
            if let (Some(spec), WorkspaceAppSource::Dir { path, .. }) =
                (&saved_app.backend, &saved_app.source)
            {
                if let Ok((new_backend, base)) = start_backend_for_app(
                    spec,
                    app_id,
                    Some(&req.slug),
                    Some(Path::new(path)),
                    None,
                ) {
                    let runtime = new_backend.runtime_info();
                    let mut guard = self.inner.lock();
                    if let Some(entry) = guard.active.get_mut(app_id) {
                        entry.backend = Some(new_backend);
                        entry.backend_base_dir = Some(base);
                        entry.instance.backend_runtime = Some(runtime.clone());
                        updated_instance.backend_runtime = Some(runtime);
                    }
                }
            }
        }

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

        let mut updated = {
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            if let Some((backend, resolved_base)) = restarted {
                entry.instance.backend_runtime = Some(backend.runtime_info());
                entry.backend = Some(backend);
                entry.backend_base_dir = Some(resolved_base);
            }
            entry.instance.revision = entry.instance.revision.saturating_add(1);
            entry.instance.clone()
        };
        refresh_controller_title(svc, &mut updated);
        emit_apps_changed(svc, &updated.workspace_id);
        Ok(updated)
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
