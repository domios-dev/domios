use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::builtin_apps;
use super::paths::AppsPaths;
use super::registry::{
    check_control, controlled_by_another_tab, emit_app_message, emit_app_state, emit_app_updated,
    emit_apps_changed, refresh_controller_title, ActiveEntry, WorkspaceAppsRegistry,
};
use super::scope;
use super::surface_apps;
use super::types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendStatus, BindWorkspaceAppRequest,
    SetWorkspaceAppOpenHandlesRequest, WorkspaceAppError, WorkspaceAppSource,
    WorkspaceAppStateResponse,
};
use super::validation::{validate_open_handles, validate_post_handle};
use crate::service::ServiceContext;

impl WorkspaceAppsRegistry {
    pub(super) fn commit_active_update(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        current: &ActiveAppInstance,
        update: impl FnOnce(&mut ActiveAppInstance),
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let admission = scope::capture_active_app_admission(svc, current)?;
        self.commit_active_entry(svc, caller_tab_id, app_id, current, &admission, |entry| {
            update(&mut entry.instance)
        })
    }

    fn commit_active_entry(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        current: &ActiveAppInstance,
        admission: &scope::ActiveAppAdmission,
        update: impl FnOnce(&mut ActiveEntry),
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        scope::with_app_lifecycle_commit(svc, &admission.identities, None, None, || {
            if !super::paths::paths_equal(AppsPaths::from_service(svc).root(), &admission.apps_root)
            {
                return Err(WorkspaceAppError::Forbidden("Apps root changed".into()));
            }
            let mux = svc.mux.read();
            if scope::active_app_team_ids_locked(
                &mux,
                current,
                &current.scope,
                current.controller_tab_id.as_deref(),
            )?
            .as_slice()
                != admission.team_ids.as_slice()
            {
                return Err(WorkspaceAppError::Forbidden(
                    "App Team admission changed".into(),
                ));
            }
            if !scope::has_full_control_locked(&mux, caller_tab_id, current) {
                return Err(WorkspaceAppError::ControlledByAnotherTab {
                    controller_tab_id: current.controller_tab_id.clone(),
                    controller_tab_title: current
                        .controller_tab_id
                        .as_deref()
                        .and_then(|id| mux.get_tab(id).map(|tab| tab.title.clone()))
                        .or_else(|| current.controller_tab_title.clone()),
                });
            }
            let mut guard = self.inner.lock();
            let entry = guard
                .active
                .get_mut(app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
            if &entry.instance != current {
                return Err(WorkspaceAppError::Forbidden("App changed".into()));
            }
            update(entry);
            let updated = entry.instance.clone();
            drop(guard);
            drop(mux);
            self.persist_app(svc, app_id);
            Ok(updated)
        })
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
            scope::resolve_bind_update(&mux, &current, req.clone())?
        };
        let team_ids =
            scope::active_app_team_ids(svc, &current, &new_scope, resolved_tab_id.as_deref())?;
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;
        let updated =
            scope::with_app_lifecycle_commit(svc, &identities, None, Some(&new_scope), || {
                let mux = svc.mux.read();
                let resolved = scope::resolve_bind_update(&mux, &current, req)?;
                if resolved
                    != (
                        new_scope.clone(),
                        resolved_tab_id.clone(),
                        resolved_title.clone(),
                        new_workspace_id.clone(),
                    )
                    || scope::active_app_team_ids_locked(
                        &mux,
                        &current,
                        &new_scope,
                        resolved_tab_id.as_deref(),
                    )? != team_ids
                {
                    return Err(WorkspaceAppError::Forbidden("App binding changed".into()));
                }
                let mut guard = self.inner.lock();
                builtin_apps::validate_tab_only_bind(
                    &current,
                    &new_scope,
                    guard
                        .active
                        .iter()
                        .map(|(id, e)| (id.as_str(), &e.instance)),
                )?;
                let entry = guard.active.get_mut(app_id).ok_or_else(|| {
                    WorkspaceAppError::NotFound(format!("App '{app_id}' not found"))
                })?;
                if entry.instance != current {
                    return Err(WorkspaceAppError::Forbidden("App changed".into()));
                }
                entry.instance.scope = new_scope.clone();
                entry.instance.controller_tab_id = resolved_tab_id;
                entry.instance.controller_tab_title = resolved_title;
                entry.instance.workspace_id = new_workspace_id;
                entry.reassign_creator(&mux);
                let updated = entry.instance.clone();
                drop(guard);
                drop(mux);
                self.persist_app(svc, app_id);
                Ok(updated)
            })?;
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
        svc.note_workspace_app_caller_activity(&current.app_id, caller_tab_id, "state");
        let open_handles = validate_open_handles(&req.open_handles)?;

        let mut updated =
            self.commit_active_update(svc, caller_tab_id, app_id, &current, |instance| {
                instance.open_handles = open_handles;
            })?;
        refresh_controller_title(svc, &mut updated);
        emit_app_updated(svc, &updated);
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
        svc.note_workspace_app_caller_activity(
            &instance.app_id,
            caller_tab_id,
            handle.unwrap_or("message"),
        );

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
        svc.note_workspace_app_caller_activity(&current.app_id, caller_tab_id, "state");

        let updated =
            self.commit_active_update(svc, caller_tab_id, app_id, &current, |instance| {
                instance.state = state;
            })?;
        let workspace_id = updated.workspace_id.clone();
        let response = WorkspaceAppStateResponse {
            app_id: updated.app_id,
            revision: updated.revision,
            state: updated.state,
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
        let _reservation = self.reserve_launch(&format!("reload:{app_id}"));
        self.reload_locked(svc, caller_tab_id, app_id)
    }

    pub(super) fn reload_waiting_node(&self, svc: &ServiceContext, app_id: &str) {
        let _reservation = self.reserve_launch(&format!("reload:{app_id}"));
        let current = self
            .inner
            .lock()
            .active
            .get(app_id)
            .map(|entry| entry.instance.clone());
        let Some(current) = current.filter(|instance| {
            instance
                .backend_runtime
                .as_ref()
                .is_some_and(|runtime| runtime.status == AppBackendStatus::NeedsRuntime)
        }) else {
            return;
        };
        let Ok(updated) = self.commit_active_update(svc, None, app_id, &current, |instance| {
            if let Some(runtime) = instance.backend_runtime.as_mut() {
                runtime.status = AppBackendStatus::Starting;
                runtime.requirement = None;
            }
        }) else {
            return;
        };
        let Ok(waiting_admission) = scope::capture_active_app_admission(svc, &updated) else {
            return;
        };
        emit_app_updated(svc, &updated);
        emit_apps_changed(svc, &updated.workspace_id);
        if let Err(error) = self.reload_locked(svc, None, app_id) {
            let current = self
                .inner
                .lock()
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone());
            if let Some(current) = current.filter(|instance| {
                instance
                    .backend_runtime
                    .as_ref()
                    .is_some_and(|runtime| runtime.status == AppBackendStatus::Starting)
            }) {
                if let Ok(failed) = self.commit_active_entry(
                    svc,
                    None,
                    app_id,
                    &current,
                    &waiting_admission,
                    |entry| {
                        if let Some(runtime) = entry.instance.backend_runtime.as_mut() {
                            runtime.status = AppBackendStatus::Failed;
                            runtime.error = Some(error.to_string());
                        }
                    },
                ) {
                    emit_app_updated(svc, &failed);
                    emit_apps_changed(svc, &failed.workspace_id);
                }
            }
        }
    }

    fn reload_locked(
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
        svc.note_workspace_app_caller_activity(&current.app_id, caller_tab_id, "state");
        let admission = scope::capture_active_app_admission(svc, &current)?;

        if current.backend.as_ref().is_some_and(|spec| {
            super::node_runtime::is_node_core_backend(&current.source, current.core, &spec.command)
        }) {
            if let Some(requirement) =
                super::node_runtime::admission().map_err(WorkspaceAppError::BackendStartFailed)?
            {
                let mut old_backend = None;
                let updated = self.commit_active_entry(
                    svc,
                    caller_tab_id,
                    app_id,
                    &current,
                    &admission,
                    |entry| {
                        old_backend = entry.backend.take();
                        entry.instance.backend_runtime =
                            Some(super::node_runtime::runtime_info(requirement));
                    },
                )?;
                if let Some(backend) = old_backend {
                    backend.stop();
                }
                emit_app_updated(svc, &updated);
                emit_apps_changed(svc, &updated.workspace_id);
                return Ok(updated);
            }
        }

        let mut old_backend = None;
        let mut base_dir = None;
        let detached =
            self.commit_active_entry(svc, caller_tab_id, app_id, &current, &admission, |entry| {
                old_backend = entry.backend.take();
                base_dir = match &entry.instance.source {
                    WorkspaceAppSource::Dir { path, .. } => Some(PathBuf::from(path)),
                    _ => entry.backend_base_dir.clone(),
                };
            })?;

        if let Some(old) = old_backend {
            old.stop();
        }

        let restarted = if let Some(spec) = current.backend.as_ref() {
            match super::backend::start_admitted_backend_for_app(
                spec,
                &current.source,
                current.core,
                app_id,
                current.slug.as_deref(),
                base_dir.as_deref(),
                None,
                &admission.apps_root,
                Some(&current.serve_url),
            ) {
                Ok((backend, resolved_base)) => Some((backend, resolved_base)),
                Err(err) => {
                    self.commit_active_entry(
                        svc,
                        caller_tab_id,
                        app_id,
                        &detached,
                        &admission,
                        |entry| {
                            entry.instance.backend_runtime = Some(AppBackendRuntimeInfo {
                                status: AppBackendStatus::Failed,
                                requirement: None,
                                port: None,
                                exit_code: None,
                                error: Some(err.to_string()),
                            });
                        },
                    )?;
                    emit_apps_changed(svc, &current.workspace_id);
                    return Err(err);
                }
            }
        } else {
            None
        };

        let backend_for_watch = restarted.as_ref().map(|(backend, _)| Arc::clone(backend));
        let result =
            self.commit_active_entry(svc, caller_tab_id, app_id, &detached, &admission, |entry| {
                if let Some((backend, resolved_base)) = restarted {
                    entry.instance.backend_runtime = Some(backend.runtime_info());
                    entry.backend = Some(backend);
                    entry.backend_base_dir = Some(resolved_base);
                }
                entry.instance.revision = entry.instance.revision.saturating_add(1);
            });
        let mut updated = match result {
            Ok(updated) => updated,
            Err(error) => {
                if let Some(backend) = &backend_for_watch {
                    backend.stop();
                }
                return Err(error);
            }
        };
        if let Some(backend) = backend_for_watch {
            self.attach_backend_exit_listener(svc, app_id, &backend);
        }
        refresh_controller_title(svc, &mut updated);
        emit_app_updated(svc, &updated);
        emit_apps_changed(svc, &updated.workspace_id);
        Ok(updated)
    }
}
