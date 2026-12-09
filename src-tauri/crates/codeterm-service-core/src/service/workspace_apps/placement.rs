use std::collections::HashMap;
use std::sync::Arc;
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

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum PlacementHostKind {
    Local,
    Viewer { peer_id: String },
}

impl PlacementHostKind {
    fn owner(&self) -> PlacementStreamOwner {
        match self {
            Self::Local => PlacementStreamOwner::Local,
            Self::Viewer { peer_id } => PlacementStreamOwner::Viewer(peer_id.clone()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum PlacementStreamOwner {
    Local,
    Viewer(String),
}

pub struct PlacementStreamGuard {
    hub: Arc<PlacementRelayHub>,
    owner: PlacementStreamOwner,
}

impl Drop for PlacementStreamGuard {
    fn drop(&mut self) {
        self.hub.close_stream(&self.owner);
    }
}

pub struct PendingPlacementGuard {
    hub: Arc<PlacementRelayHub>,
    request_id: String,
    armed: bool,
}

impl PendingPlacementGuard {
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    pub fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingPlacementGuard {
    fn drop(&mut self) {
        if self.armed {
            self.hub.cancel_request(&self.request_id);
        }
    }
}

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
    #[serde(default)]
    pub host_id: String,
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

struct PlacementHostEntry {
    kind: PlacementHostKind,
    registered_seq: u64,
}

struct PendingPlacement {
    app_id: String,
    target_host_id: String,
    target_kind: PlacementHostKind,
    tx: oneshot::Sender<SubmitPlacementResultRequest>,
}

#[derive(Default)]
struct PlacementHubInner {
    hosts: HashMap<String, PlacementHostEntry>,
    next_seq: u64,
    local_streams: usize,
    viewer_streams: HashMap<String, usize>,
    pending: HashMap<String, PendingPlacement>,
}

#[derive(Default)]
pub struct PlacementRelayHub {
    inner: Mutex<PlacementHubInner>,
}

impl PlacementRelayHub {
    pub fn open_stream(self: &Arc<Self>, owner: PlacementStreamOwner) -> PlacementStreamGuard {
        let mut guard = self.inner.lock();
        match &owner {
            PlacementStreamOwner::Local => {
                guard.local_streams = guard.local_streams.saturating_add(1);
            }
            PlacementStreamOwner::Viewer(peer_id) => {
                let count = guard.viewer_streams.entry(peer_id.clone()).or_insert(0);
                *count = count.saturating_add(1);
            }
        }
        PlacementStreamGuard {
            hub: Arc::clone(self),
            owner,
        }
    }

    fn close_stream(&self, owner: &PlacementStreamOwner) {
        let mut guard = self.inner.lock();
        let owner_gone = match owner {
            PlacementStreamOwner::Local => {
                guard.local_streams = guard.local_streams.saturating_sub(1);
                guard.local_streams == 0
            }
            PlacementStreamOwner::Viewer(peer_id) => {
                let remaining = match guard.viewer_streams.get_mut(peer_id) {
                    Some(count) => {
                        *count = count.saturating_sub(1);
                        *count
                    }
                    None => 0,
                };
                if remaining == 0 {
                    guard.viewer_streams.remove(peer_id);
                    true
                } else {
                    false
                }
            }
        };
        if !owner_gone {
            return;
        }
        let removed_hosts: Vec<String> = guard
            .hosts
            .iter()
            .filter(|(_, entry)| entry.kind.owner() == *owner)
            .map(|(id, _)| id.clone())
            .collect();
        for host_id in &removed_hosts {
            guard.hosts.remove(host_id);
        }
        if !removed_hosts.is_empty() {
            guard
                .pending
                .retain(|_, pending| !removed_hosts.iter().any(|id| id == &pending.target_host_id));
        }
    }

    pub fn upsert_host(
        &self,
        host_id: &str,
        kind: PlacementHostKind,
    ) -> Result<(), WorkspaceAppError> {
        let trimmed = host_id.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_HOST_ID_LEN {
            return Err(WorkspaceAppError::BadRequest(
                "host_id must be 1..=128 non-empty characters".into(),
            ));
        }
        let mut guard = self.inner.lock();
        if !guard.hosts.contains_key(trimmed) && guard.hosts.len() >= MAX_PLACEMENT_HOSTS {
            // Evict the oldest viewer before touching any local owner host.
            let evict = guard
                .hosts
                .iter()
                .filter(|(_, entry)| !matches!(entry.kind, PlacementHostKind::Local))
                .min_by_key(|(_, entry)| entry.registered_seq)
                .or_else(|| {
                    guard
                        .hosts
                        .iter()
                        .min_by_key(|(_, entry)| entry.registered_seq)
                })
                .map(|(id, _)| id.clone());
            if let Some(evict_id) = evict {
                guard.hosts.remove(&evict_id);
            }
        }
        guard.next_seq = guard.next_seq.saturating_add(1);
        let seq = guard.next_seq;
        guard.hosts.insert(
            trimmed.to_owned(),
            PlacementHostEntry {
                kind,
                registered_seq: seq,
            },
        );
        Ok(())
    }

    pub fn remove_host(&self, host_id: &str, caller_kind: &PlacementHostKind) {
        let trimmed = host_id.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut guard = self.inner.lock();
        let owns_entry = guard
            .hosts
            .get(trimmed)
            .is_some_and(|entry| entry.kind == *caller_kind);
        if owns_entry {
            guard.hosts.remove(trimmed);
            guard
                .pending
                .retain(|_, pending| pending.target_host_id != trimmed);
        }
    }

    fn evict_host(&self, host_id: &str) {
        let mut guard = self.inner.lock();
        guard.hosts.remove(host_id);
    }

    pub fn select_host(&self) -> Option<(String, PlacementHostKind)> {
        let guard = self.inner.lock();
        guard
            .hosts
            .iter()
            .filter(|(_, entry)| matches!(entry.kind, PlacementHostKind::Local))
            .max_by_key(|(_, entry)| entry.registered_seq)
            .or_else(|| {
                guard
                    .hosts
                    .iter()
                    .max_by_key(|(_, entry)| entry.registered_seq)
            })
            .map(|(id, entry)| (id.clone(), entry.kind.clone()))
    }

    #[cfg(test)]
    pub fn has_host(&self) -> bool {
        !self.inner.lock().hosts.is_empty()
    }

    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        self.inner.lock().pending.len()
    }

    pub fn begin_request(
        self: &Arc<Self>,
        app_id: &str,
        target_host_id: &str,
        target_kind: PlacementHostKind,
    ) -> (
        PendingPlacementGuard,
        oneshot::Receiver<SubmitPlacementResultRequest>,
    ) {
        let hex = uuid::Uuid::new_v4().simple().to_string();
        let request_id = format!("plc_{}", &hex[..12]);
        let (tx, rx) = oneshot::channel();
        self.inner.lock().pending.insert(
            request_id.clone(),
            PendingPlacement {
                app_id: app_id.to_owned(),
                target_host_id: target_host_id.to_owned(),
                target_kind,
                tx,
            },
        );
        let guard = PendingPlacementGuard {
            hub: Arc::clone(self),
            request_id,
            armed: true,
        };
        (guard, rx)
    }

    pub fn complete_request(
        &self,
        app_id: &str,
        caller_kind: &PlacementHostKind,
        result: SubmitPlacementResultRequest,
    ) -> bool {
        let sender = {
            let mut guard = self.inner.lock();
            let trimmed_host = result.host_id.trim();
            let matches = guard
                .pending
                .get(&result.request_id)
                .is_some_and(|pending| {
                    pending.app_id == app_id
                        && pending.target_host_id == trimmed_host
                        && pending.target_kind == *caller_kind
                });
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
    target_host_id: &'a str,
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
            "target_host_id": spec.target_host_id,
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

pub struct PreparedPlacement {
    action: &'static str,
    instance: ActiveAppInstance,
    zone: Option<AppDockZone>,
    target: Option<AppUndockTarget>,
    default_reopen_collapsed: bool,
    caller_tab_id: Option<String>,
    target_host_id: String,
    target_kind: PlacementHostKind,
}

impl WorkspaceAppsRegistry {
    pub fn open_placement_stream(&self, owner: PlacementStreamOwner) -> PlacementStreamGuard {
        self.placement.open_stream(owner)
    }

    pub fn update_placement_host(
        &self,
        req: UpdatePlacementHostRequest,
        kind: PlacementHostKind,
    ) -> Result<(), WorkspaceAppError> {
        match req.action {
            PlacementHostAction::Upsert => self.placement.upsert_host(&req.host_id, kind),
            PlacementHostAction::Remove => {
                self.placement.remove_host(&req.host_id, &kind);
                Ok(())
            }
        }
    }

    pub fn submit_placement_result(
        &self,
        app_id: &str,
        caller_kind: PlacementHostKind,
        req: SubmitPlacementResultRequest,
    ) -> Result<bool, WorkspaceAppError> {
        if req.request_id.trim().is_empty() {
            return Err(WorkspaceAppError::BadRequest(
                "request_id is required".into(),
            ));
        }
        if req.host_id.trim().is_empty() {
            return Err(WorkspaceAppError::BadRequest("host_id is required".into()));
        }
        Ok(self.placement.complete_request(app_id, &caller_kind, req))
    }

    #[cfg(test)]
    pub fn placement_pending_count(&self) -> usize {
        self.placement.pending_count()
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

    fn prepare_placement(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        op: PlacementOp,
    ) -> Result<PreparedPlacement, WorkspaceAppError> {
        let instance = self.resolve_controlled_instance(svc, caller_tab_id, app_id)?;
        let Some((target_host_id, target_kind)) = self.placement.select_host() else {
            return Err(WorkspaceAppError::PlacementFailed {
                code: "placement_owner_unavailable".to_string(),
                app_id: instance.app_id,
                action: op.action.to_string(),
                message: format!(
                    "Cannot {} app '{app_id}': no Domios UI placement host is connected to apply layout changes.",
                    op.action
                ),
            });
        };
        Ok(PreparedPlacement {
            action: op.action,
            instance,
            zone: op.zone,
            target: op.target,
            default_reopen_collapsed: op.default_reopen_collapsed,
            caller_tab_id: caller_tab_id.map(str::to_owned),
            target_host_id,
            target_kind,
        })
    }

    pub fn prepare_dock(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: DockWorkspaceAppRequest,
    ) -> Result<PreparedPlacement, WorkspaceAppError> {
        self.prepare_placement(
            svc,
            caller_tab_id,
            app_id,
            PlacementOp {
                action: "dock",
                zone: Some(req.zone),
                target: None,
                default_reopen_collapsed: true,
            },
        )
    }

    pub fn prepare_undock(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
        req: UndockWorkspaceAppRequest,
    ) -> Result<PreparedPlacement, WorkspaceAppError> {
        self.prepare_placement(
            svc,
            caller_tab_id,
            app_id,
            PlacementOp {
                action: "undock",
                zone: None,
                target: Some(req.target),
                default_reopen_collapsed: false,
            },
        )
    }

    pub fn prepare_focus(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        app_id: &str,
    ) -> Result<PreparedPlacement, WorkspaceAppError> {
        self.prepare_placement(
            svc,
            caller_tab_id,
            app_id,
            PlacementOp {
                action: "focus",
                zone: None,
                target: None,
                default_reopen_collapsed: true,
            },
        )
    }

    pub async fn execute_placement(
        &self,
        svc: &ServiceContext,
        prepared: PreparedPlacement,
        timeout: Duration,
    ) -> Result<WorkspaceAppPlacementResponse, WorkspaceAppError> {
        let PreparedPlacement {
            action,
            instance,
            zone: requested_zone,
            target: requested_target,
            default_reopen_collapsed,
            caller_tab_id,
            target_host_id,
            target_kind,
        } = prepared;

        let actor = if caller_tab_id.is_some() {
            "agent"
        } else {
            "owner"
        };
        let ts = now_epoch_ms();
        let (mut pending_guard, rx) =
            self.placement
                .begin_request(&instance.app_id, &target_host_id, target_kind);

        emit_app_placement(
            svc,
            PlacementEmitSpec {
                request_id: pending_guard.request_id(),
                target_host_id: &target_host_id,
                action,
                instance: &instance,
                zone: requested_zone,
                target: requested_target,
                actor,
                caller_tab_id: caller_tab_id.as_deref(),
                reopen_collapsed: default_reopen_collapsed,
                ts,
            },
        );

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) if reply.ok => {
                pending_guard.disarm();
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
                    caller_tab_id,
                    reopen_collapsed: reply.reopened_collapsed,
                    ts,
                })
            }
            Ok(Ok(reply)) => {
                pending_guard.disarm();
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
            Ok(Err(_)) => Err(WorkspaceAppError::PlacementFailed {
                code: "placement_owner_unavailable".to_string(),
                app_id: instance.app_id.clone(),
                action: action.to_string(),
                message: format!(
                    "Placement host disconnected before acknowledging {action} for app '{}'.",
                    instance.app_id
                ),
            }),
            Err(_) => {
                drop(pending_guard);
                self.placement.evict_host(&target_host_id);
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
        let prepared = self.prepare_dock(svc, caller_tab_id, app_id, req)?;
        self.execute_placement(svc, prepared, timeout).await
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
        let prepared = self.prepare_undock(svc, caller_tab_id, app_id, req)?;
        self.execute_placement(svc, prepared, timeout).await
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
        let prepared = self.prepare_focus(svc, caller_tab_id, app_id)?;
        self.execute_placement(svc, prepared, timeout).await
    }
}

#[cfg(test)]
#[path = "placement/tests.rs"]
mod tests;
