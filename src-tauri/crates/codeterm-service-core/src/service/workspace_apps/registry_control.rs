use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::builtin_apps;
use super::paths::AppsPaths;
use super::registry::{
    check_control, controlled_by_another_tab, emit_app_message, emit_app_state, emit_app_updated,
    emit_apps_changed, refresh_controller_title, WorkspaceAppsRegistry,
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
        let _guard = self.reload_lock.lock();
        self.reload_locked(svc, caller_tab_id, app_id)
    }

    pub(super) fn reload_waiting_node(&self, svc: &ServiceContext, app_id: &str) {
        let _guard = self.reload_lock.lock();
        let updated = {
            let mut guard = self.inner.lock();
            guard.active.get_mut(app_id).and_then(|entry| {
                let runtime = entry.instance.backend_runtime.as_mut()?;
                if runtime.status != AppBackendStatus::NeedsRuntime {
                    return None;
                }
                runtime.status = AppBackendStatus::Starting;
                runtime.requirement = None;
                Some(entry.instance.clone())
            })
        };
        let Some(updated) = updated else {
            return;
        };
        emit_app_updated(svc, &updated);
        emit_apps_changed(svc, &updated.workspace_id);
        if let Err(error) = self.reload_locked(svc, None, app_id) {
            let failed = {
                let mut guard = self.inner.lock();
                guard.active.get_mut(app_id).and_then(|entry| {
                    let runtime = entry.instance.backend_runtime.as_mut()?;
                    if runtime.status != AppBackendStatus::Starting {
                        return None;
                    }
                    runtime.status = AppBackendStatus::Failed;
                    runtime.error = Some(error.to_string());
                    Some(entry.instance.clone())
                })
            };
            if let Some(failed) = failed {
                emit_app_updated(svc, &failed);
                emit_apps_changed(svc, &failed.workspace_id);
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

        if current.backend.as_ref().is_some_and(|spec| {
            super::node_runtime::is_node_core_backend(&current.source, &spec.command)
        }) {
            if let Some(requirement) =
                super::node_runtime::admission().map_err(WorkspaceAppError::BackendStartFailed)?
            {
                let mut guard = self.inner.lock();
                let entry = guard.active.get_mut(app_id).ok_or_else(|| {
                    WorkspaceAppError::NotFound(format!("App '{app_id}' not found"))
                })?;
                let old_backend = entry.backend.take();
                entry.instance.backend_runtime =
                    Some(super::node_runtime::runtime_info(requirement));
                let updated = entry.instance.clone();
                drop(guard);
                if let Some(backend) = old_backend {
                    backend.stop();
                }
                emit_app_updated(svc, &updated);
                emit_apps_changed(svc, &updated.workspace_id);
                return Ok(updated);
            }
        }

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
            match super::backend::start_admitted_backend_for_app(
                spec,
                &current.source,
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
                            requirement: None,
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
