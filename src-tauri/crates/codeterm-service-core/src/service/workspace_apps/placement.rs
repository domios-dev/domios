use serde_json::json;

use super::registry::{check_control, now_epoch_ms, WorkspaceAppsRegistry};
use super::surface_apps;
use super::types::{
    AppDockZone, AppUndockTarget, DockWorkspaceAppRequest, UndockWorkspaceAppRequest,
    WorkspaceAppError, WorkspaceAppPlacementResponse,
};
use crate::service::ServiceContext;

fn emit_app_placement(svc: &ServiceContext, response: &WorkspaceAppPlacementResponse) {
    svc.ui.emit(
        "workspace-app-placement",
        json!({
            "action": response.action,
            "app_id": response.app_id,
            "workspace_id": response.workspace_id,
            "zone": response.zone.map(AppDockZone::as_str),
            "target": response.target.map(AppUndockTarget::as_str),
            "actor": response.actor,
            "caller_tab_id": response.caller_tab_id,
            "reopen_collapsed": response.reopen_collapsed,
            "ts": response.ts,
        }),
    );
}

impl WorkspaceAppsRegistry {
    fn resolve_controlled_instance(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<super::types::ActiveAppInstance, WorkspaceAppError> {
        let current = if surface_apps::parse_surface_app_id(app_id).is_some() {
            surface_apps::find_active_surface_app(svc, app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        } else {
            let guard = self.inner.lock();
            guard
                .active
                .get(app_id)
                .map(|entry| entry.instance.clone())
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        };
        check_control(svc, caller_tab_id, &current)?;
        Ok(current)
    }

    pub fn dock(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: DockWorkspaceAppRequest,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        let instance = self.resolve_controlled_instance(svc, caller_tab_id, app_id)?;
        let response = WorkspaceAppPlacementResponse {
            ok: true,
            action: "dock".to_string(),
            app_id: instance.app_id,
            workspace_id: instance.workspace_id,
            zone: Some(req.zone),
            target: None,
            actor: if caller_tab_id.is_some() {
                "agent".to_string()
            } else {
                "owner".to_string()
            },
            caller_tab_id: caller_tab_id.map(str::to_owned),
            reopen_collapsed: true,
            ts: now_epoch_ms(),
        };
        emit_app_placement(svc, &response);
        Ok(response)
    }

    pub fn undock(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: UndockWorkspaceAppRequest,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        let instance = self.resolve_controlled_instance(svc, caller_tab_id, app_id)?;
        let response = WorkspaceAppPlacementResponse {
            ok: true,
            action: "undock".to_string(),
            app_id: instance.app_id,
            workspace_id: instance.workspace_id,
            zone: None,
            target: Some(req.target),
            actor: if caller_tab_id.is_some() {
                "agent".to_string()
            } else {
                "owner".to_string()
            },
            caller_tab_id: caller_tab_id.map(str::to_owned),
            reopen_collapsed: false,
            ts: now_epoch_ms(),
        };
        emit_app_placement(svc, &response);
        Ok(response)
    }

    pub fn focus(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        let instance = self.resolve_controlled_instance(svc, caller_tab_id, app_id)?;
        let response = WorkspaceAppPlacementResponse {
            ok: true,
            action: "focus".to_string(),
            app_id: instance.app_id,
            workspace_id: instance.workspace_id,
            zone: None,
            target: None,
            actor: if caller_tab_id.is_some() {
                "agent".to_string()
            } else {
                "owner".to_string()
            },
            caller_tab_id: caller_tab_id.map(str::to_owned),
            reopen_collapsed: true,
            ts: now_epoch_ms(),
        };
        emit_app_placement(svc, &response);
        Ok(response)
    }
}
