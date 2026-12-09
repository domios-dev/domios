use std::collections::{HashMap, HashSet};
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::oneshot;

use super::core_apps;
use super::registry::{check_control, now_epoch_ms, WorkspaceAppsRegistry};
use super::surface_apps;
use super::types::{
    ActiveAppInstance, AppDockZone, AppUndockTarget, DockWorkspaceAppRequest,
    UndockWorkspaceAppRequest, WorkspaceAppError, WorkspaceAppPlacementResponse,
};
use crate::service::ServiceContext;

pub const DEFAULT_PLACEMENT_TIMEOUT_MS: u64 = 2_000;
pub const MAX_PLACEMENT_RESULT_BODY_BYTES: usize = 16 * 1024;
const MAX_PLACEMENT_HOSTS: usize = 32;
const MAX_HOST_ID_LEN: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlacementHostAction {
    Upsert,
    Remove,
}

#[derive(Clone, Debug, Deserialize)]
pub struct UpdatePlacementHostRequest {
    pub host_id: String,
    pub action: PlacementHostAction,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmitPlacementResultRequest {
    pub request_id: String,
    pub ok: bool,
    #[serde(default)]
    pub zone: Option<AppDockZone>,
    #[serde(default)]
    pub target: Option<AppUndockTarget>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub reopened_collapsed: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

struct PendingPlacement {
    app_id: String,
    tx: oneshot::Sender<SubmitPlacementResultRequest>,
}

#[derive(Default)]
struct PlacementHubInner {
    hosts: HashSet<String>,
    pending: HashMap<String, PendingPlacement>,
}

#[derive(Default)]
pub struct PlacementRelayHub {
    inner: Mutex<PlacementHubInner>,
}

impl PlacementRelayHub {
    pub fn upsert_host(&self, host_id: &str) -> Result<(), WorkspaceAppError> {
        let trimmed = host_id.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_HOST_ID_LEN {
            return Err(WorkspaceAppError::BadRequest(
                "host_id must be 1..=128 non-empty characters".into(),
            ));
        }
        let mut guard = self.inner.lock();
        if !guard.hosts.contains(trimmed) && guard.hosts.len() >= MAX_PLACEMENT_HOSTS {
            if let Some(evict) = guard.hosts.iter().min().cloned() {
                guard.hosts.remove(&evict);
            }
        }
        guard.hosts.insert(trimmed.to_owned());
        Ok(())
    }

    pub fn remove_host(&self, host_id: &str) {
        let trimmed = host_id.trim();
        if trimmed.is_empty() {
            return;
        }
        self.inner.lock().hosts.remove(trimmed);
    }

    pub fn has_host(&self) -> bool {
        !self.inner.lock().hosts.is_empty()
    }

    pub fn begin_request(
        &self,
        app_id: &str,
    ) -> (String, oneshot::Receiver<SubmitPlacementResultRequest>) {
        let hex = uuid::Uuid::new_v4().simple().to_string();
        let request_id = format!("plc_{}", &hex[..12]);
        let (tx, rx) = oneshot::channel();
        self.inner.lock().pending.insert(
            request_id.clone(),
            PendingPlacement {
                app_id: app_id.to_owned(),
                tx,
            },
        );
        (request_id, rx)
    }

    pub fn complete_request(&self, app_id: &str, result: SubmitPlacementResultRequest) -> bool {
        let sender = {
            let mut guard = self.inner.lock();
            let matches = guard
                .pending
                .get(&result.request_id)
                .is_some_and(|pending| pending.app_id == app_id);
            if !matches {
                return false;
            }
            guard.pending.remove(&result.request_id).map(|p| p.tx)
        };
        match sender {
            Some(tx) => tx.send(result).is_ok(),
            None => false,
        }
    }

    pub fn cancel_request(&self, request_id: &str) {
        self.inner.lock().pending.remove(request_id);
    }
}

struct PlacementEmitSpec<'a> {
    request_id: &'a str,
    action: &'a str,
    instance: &'a ActiveAppInstance,
    zone: Option<AppDockZone>,
    target: Option<AppUndockTarget>,
    actor: &'a str,
    caller_tab_id: Option<&'a str>,
    reopen_collapsed: bool,
    ts: u64,
}

fn emit_app_placement(svc: &ServiceContext, spec: PlacementEmitSpec<'_>) {
    svc.ui.emit(
        "workspace-app-placement",
        json!({
            "request_id": spec.request_id,
            "action": spec.action,
            "app_id": spec.instance.app_id,
            "workspace_id": spec.instance.workspace_id,
            "zone": spec.zone.map(AppDockZone::as_str),
            "target": spec.target.map(AppUndockTarget::as_str),
            "actor": spec.actor,
            "caller_tab_id": spec.caller_tab_id,
            "reopen_collapsed": spec.reopen_collapsed,
            "ts": spec.ts,
        }),
    );
}

struct PlacementOp {
    action: &'static str,
    zone: Option<AppDockZone>,
    target: Option<AppUndockTarget>,
    default_reopen_collapsed: bool,
}

impl WorkspaceAppsRegistry {
    pub fn update_placement_host(
        &self,
        req: UpdatePlacementHostRequest,
    ) -> Result<(), WorkspaceAppError> {
        match req.action {
            PlacementHostAction::Upsert => self.placement.upsert_host(&req.host_id),
            PlacementHostAction::Remove => {
                self.placement.remove_host(&req.host_id);
                Ok(())
            }
        }
    }

    pub fn submit_placement_result(
        &self,
        app_id: &str,
        req: SubmitPlacementResultRequest,
    ) -> Result<bool, WorkspaceAppError> {
        if req.request_id.trim().is_empty() {
            return Err(WorkspaceAppError::BadRequest(
                "request_id is required".into(),
            ));
        }
        Ok(self.placement.complete_request(app_id, req))
    }

    fn resolve_controlled_instance(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let current = if surface_apps::parse_surface_app_id(app_id).is_some() {
            surface_apps::find_active_surface_app(svc, app_id)
                .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?
        } else {
            let active = {
                let guard = self.inner.lock();
                guard.active.get(app_id).map(|entry| entry.instance.clone())
            };
            match active {
                Some(instance) => instance,
                None => {
                    let is_saved_slug = core_apps::collect_all_saved_apps(svc)
                        .iter()
                        .any(|saved| saved.slug == app_id);
                    if is_saved_slug {
                        return Err(WorkspaceAppError::NotFound(format!(
                            "App '{app_id}' is not running"
                        )));
                    }
                    return Err(WorkspaceAppError::NotFound(format!(
                        "App '{app_id}' not found"
                    )));
                }
            }
        };
        check_control(svc, caller_tab_id, &current)?;
        Ok(current)
    }

    async fn apply_placement_with_timeout(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        op: PlacementOp,
        timeout: Duration,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        let action = op.action;
        let requested_zone = op.zone;
        let requested_target = op.target;
        let instance = self.resolve_controlled_instance(svc, caller_tab_id, app_id)?;
        if !self.placement.has_host() {
            return Err(WorkspaceAppError::PlacementFailed {
                code: "placement_owner_unavailable".to_string(),
                app_id: instance.app_id,
                action: action.to_string(),
                message: format!(
                    "Cannot {action} app '{app_id}': no Domios UI placement host is connected to apply layout changes."
                ),
            });
        }

        let actor = if caller_tab_id.is_some() {
            "agent"
        } else {
            "owner"
        };
        let ts = now_epoch_ms();
        let (request_id, rx) = self.placement.begin_request(&instance.app_id);

        emit_app_placement(
            svc,
            PlacementEmitSpec {
                request_id: &request_id,
                action,
                instance: &instance,
                zone: requested_zone,
                target: requested_target,
                actor,
                caller_tab_id,
                reopen_collapsed: op.default_reopen_collapsed,
                ts,
            },
        );

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) if reply.ok => {
                let applied_zone = reply.zone.or(requested_zone);
                let applied_target = reply.target.or(requested_target);
                Ok(WorkspaceAppPlacementResponse {
                    ok: true,
                    applied: true,
                    action: action.to_string(),
                    app_id: instance.app_id,
                    workspace_id: instance.workspace_id,
                    zone: applied_zone,
                    target: applied_target,
                    mode: reply.mode,
                    actor: actor.to_string(),
                    caller_tab_id: caller_tab_id.map(str::to_owned),
                    reopen_collapsed: reply.reopened_collapsed,
                    ts,
                })
            }
            Ok(Ok(reply)) => {
                let code = reply
                    .error
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("zone_unavailable")
                    .to_string();
                let message = reply
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        format!(
                            "Placement host refused {action} for app '{}'",
                            instance.app_id
                        )
                    });
                Err(WorkspaceAppError::PlacementFailed {
                    code,
                    app_id: instance.app_id,
                    action: action.to_string(),
                    message,
                })
            }
            Ok(Err(_)) | Err(_) => {
                self.placement.cancel_request(&request_id);
                Err(WorkspaceAppError::PlacementTimeout {
                    app_id: instance.app_id.clone(),
                    action: action.to_string(),
                    message: format!(
                        "Placement host did not acknowledge {action} for app '{}' before timeout.",
                        instance.app_id
                    ),
                })
            }
        }
    }

    pub async fn dock(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: DockWorkspaceAppRequest,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        self.dock_with_timeout(
            svc,
            caller_tab_id,
            app_id,
            req,
            Duration::from_millis(DEFAULT_PLACEMENT_TIMEOUT_MS),
        )
        .await
    }

    pub async fn dock_with_timeout(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: DockWorkspaceAppRequest,
        timeout: Duration,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        self.apply_placement_with_timeout(
            svc,
            caller_tab_id,
            app_id,
            PlacementOp {
                action: "dock",
                zone: Some(req.zone),
                target: None,
                default_reopen_collapsed: true,
            },
            timeout,
        )
        .await
    }

    pub async fn undock(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: UndockWorkspaceAppRequest,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        self.undock_with_timeout(
            svc,
            caller_tab_id,
            app_id,
            req,
            Duration::from_millis(DEFAULT_PLACEMENT_TIMEOUT_MS),
        )
        .await
    }

    pub async fn undock_with_timeout(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: UndockWorkspaceAppRequest,
        timeout: Duration,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        self.apply_placement_with_timeout(
            svc,
            caller_tab_id,
            app_id,
            PlacementOp {
                action: "undock",
                zone: None,
                target: Some(req.target),
                default_reopen_collapsed: false,
            },
            timeout,
        )
        .await
    }

    pub async fn focus(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        self.focus_with_timeout(
            svc,
            caller_tab_id,
            app_id,
            Duration::from_millis(DEFAULT_PLACEMENT_TIMEOUT_MS),
        )
        .await
    }

    pub async fn focus_with_timeout(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        timeout: Duration,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        self.apply_placement_with_timeout(
            svc,
            caller_tab_id,
            app_id,
            PlacementOp {
                action: "focus",
                zone: None,
                target: None,
                default_reopen_collapsed: true,
            },
            timeout,
        )
        .await
    }
}

#[cfg(test)]
#[path = "placement/tests.rs"]
mod tests;
