use super::{
    storage::{Metadata, Settings},
    ServiceContext,
};
use crate::prelude::*;
use codeterm_neighbors::{
    permissions::{MachineAccess, Permission},
    Result,
};
use codeterm_types::plan::ExecutionIntent;
#[cfg(test)]
use serde_json::json;
pub mod tools;

#[derive(Default)]
pub struct RestoreWakeQueue {
    state: parking_lot::Mutex<RestoreWakeState>,
}

#[derive(Default)]
struct RestoreWakeState {
    seq: u64,
    waiting: std::collections::BTreeSet<String>,
    in_flight: std::collections::HashSet<String>,
    grants_loaded_uids: std::collections::HashSet<String>,
    settled_generation: Option<u64>,
    settled_reason: Option<String>,
}

struct InFlightGuard {
    svc: ServiceContext,
    tab_id: String,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.svc
            .neighbor_cell()
            .restore_wake_queue
            .state
            .lock()
            .in_flight
            .remove(&self.tab_id);
    }
}

/// "Not yet" neighbor reasons queue the concierge while startup is still in flight
/// instead of failing permanently. Known refusals settle immediately.
fn is_pending_neighbor_status(reason: &str, grants_loaded: bool) -> bool {
    reason.starts_with("receiver_status_unknown:")
        || (!grants_loaded && reason.starts_with("neighbor_restore_grant_required:"))
}

fn reconcile_neighbor_restore_waiters(svc: &ServiceContext) {
    let queue = &svc.neighbor_cell().restore_wake_queue;
    if codeterm_service_core::crash::shutdown::is_shutting_down() {
        let mut state = queue.state.lock();
        state.waiting.clear();
        state.in_flight.clear();
        return;
    }
    let current_gen = svc.neighbor_history_generation();
    let (candidates, grants_loaded_uids, settled, settled_reason) = {
        let state = queue.state.lock();
        if state.waiting.is_empty() {
            return;
        }
        (
            state.waiting.iter().cloned().collect::<Vec<_>>(),
            state.grants_loaded_uids.clone(),
            state.settled_generation == Some(current_gen),
            state.settled_reason.clone(),
        )
    };
    let mut to_wake = Vec::new();
    let mut to_fail: Vec<(String, String)> = Vec::new();
    let mut to_drop = Vec::new();
    for tab_id in candidates {
        let tab_info = {
            let mux = svc.mux.read();
            mux.get_tab(&tab_id).and_then(|tab| {
                if !tab.frozen {
                    return None;
                }
                let authority = tab.neighbor_authority.as_ref()?;
                Some((
                    authority.uid.clone(),
                    tab.restorable_launch.permission_bypass_requested,
                ))
            })
        };
        let Some((uid, bypass)) = tab_info else {
            to_drop.push(tab_id);
            continue;
        };
        match svc.require_neighbor_restore_grant(&tab_id, bypass) {
            Ok(()) => to_wake.push(tab_id),
            Err(reason) => {
                let grants_loaded = grants_loaded_uids.contains(&uid);
                if !settled && is_pending_neighbor_status(&reason, grants_loaded) {
                    continue;
                }
                let effective = if settled && reason.starts_with("receiver_status_unknown:") {
                    settled_reason
                        .clone()
                        .unwrap_or_else(|| codeterm_neighbors::Error::RestoreGrantRequired.to_string())
                } else {
                    reason
                };
                to_fail.push((tab_id, effective));
            }
        }
    }
    let dispatch: Vec<String> = {
        let mut state = queue.state.lock();
        for id in to_drop {
            state.waiting.remove(&id);
        }
        for (id, _) in &to_fail {
            state.waiting.remove(id);
        }
        let mut admitted = Vec::new();
        for id in to_wake {
            state.waiting.remove(&id);
            if state.in_flight.insert(id.clone()) {
                admitted.push(id);
            }
        }
        admitted
    };
    for (tab_id, reason) in to_fail {
        if svc
            .mux
            .read()
            .get_tab(&tab_id)
            .is_some_and(|tab| tab.frozen)
        {
            svc.record_wake_failure(&tab_id, &reason);
        }
    }
    if dispatch.is_empty() {
        return;
    }
    let rt = svc.rt.clone();
    let owner = svc.clone();
    rt.spawn_blocking(move || {
        for tab_id in dispatch {
            let _guard = InFlightGuard {
                svc: owner.clone(),
                tab_id: tab_id.clone(),
            };
            if codeterm_service_core::crash::shutdown::is_shutting_down() {
                continue;
            }
            let still_frozen = owner
                .mux
                .read()
                .get_tab(&tab_id)
                .is_some_and(|tab| tab.frozen);
            if still_frozen {
                if let Err(error) = owner.wake_tab_on_request(&tab_id) {
                    log::debug!("[tab-wake] queued neighbor wake tab={tab_id}: {error}");
                }
            }
        }
    });
}

pub struct RestoreGrant {
    generation: u64,
    uid: String,
    friendship: String,
    nonce: String,
    access: MachineAccess,
}

impl RestoreGrant {
    fn matches(
        &self,
        authority: &crate::multiplexer::types::NeighborAuthority,
        nonce: Option<&str>,
        generation: u64,
        bypass: bool,
    ) -> bool {
        self.generation == generation
            && self.uid == authority.uid
            && self.friendship == authority.friendship_id
            && Some(self.nonce.as_str()) == nonce
            && (self.access == MachineAccess::Full) == bypass
    }
}

pub async fn prepare_folder(
    metadata: &Metadata,
    friendship: &str,
    permission: &Permission,
) -> std::result::Result<String, String> {
    permission.validate().map_err(|error| error.to_string())?;
    let own = metadata
        .friend_folder(friendship)
        .map_err(|error| error.to_string())?;
    let selected = permission.folder.as_ref().map(std::path::PathBuf::from);
    tokio::task::spawn_blocking(move || {
        let path = selected.as_ref().unwrap_or(&own);
        if selected.is_none() {
            codeterm_util::private_file::create_dir_all(path).map_err(|error| error.to_string())?;
        }
        if !path.is_absolute() || !path.is_dir() {
            return Err("Neighbor folder must be an existing absolute directory".into());
        }
        let canonical = path.canonicalize().map_err(|error| error.to_string())?;
        canonical
            .to_str()
            .map(codeterm_paths::strip_verbatim_prefix)
            .ok_or("Neighbor folder must be Unicode".into())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn sandbox_label(
    capability: &codeterm_plugin::provider::ExecutionSandboxCapability,
    platform: &str,
    runtime: bool,
    access: MachineAccess,
) -> std::result::Result<Option<String>, String> {
    let (intent, label) = match access {
        MachineAccess::Full => return Ok(None),
        MachineAccess::None => {
            return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string())
        }
        MachineAccess::ReadOnly => (ExecutionIntent::ReadOnly, "read-only"),
        MachineAccess::Folder => (ExecutionIntent::Mutating, "workspace-write"),
    };
    match capability.resolve(&intent, platform, runtime) {
        Ok(Some(_)) => Ok(Some(label.into())),
        _ if access == MachineAccess::Folder => {
            sandbox_label(capability, platform, runtime, MachineAccess::ReadOnly)
        }
        _ => Ok(None),
    }
}

pub trait NeighborsExt {
    fn clear_neighbor_friend_restore_grants(&self, uid: &str, friendship: &str);
    #[cfg(test)]
    fn clear_neighbor_restore_grants(&self, uid: &str);
    fn remember_neighbor_restore_grant(&self, tab_id: &str, access: MachineAccess);
    fn neighbor_restore_grant(&self, tab_id: &str, access: MachineAccess) -> Option<RestoreGrant>;
    fn refresh_neighbor_restore_grants(
        &self,
        uid: &str,
        settings: &Settings,
        before_publish: impl FnOnce(),
    );
    fn prepare_neighbor_restore_grant(
        &self,
        tab_id: &str,
        provider: &str,
        params: &crate::service::SpawnAgentParams,
    ) -> std::result::Result<(), String>;
    fn require_neighbor_restore_grant(
        &self,
        tab_id: &str,
        bypass: bool,
    ) -> std::result::Result<(), String>;
    fn admit_neighbor_restore_wake(
        &self,
        tab_id: &str,
        bypass: bool,
    ) -> std::result::Result<codeterm_service_core::ports::neighbors::NeighborWakeAdmission, String>;
    fn forget_neighbor_restore_wake(&self, tab_id: &str);
    fn forget_all_neighbor_restore_wakes(&self);
    fn notify_neighbor_restore_ready(&self, uid: Option<&str>);
    fn settle_neighbor_restore_startup(&self, uid: Option<&str>, reason: Option<String>);
    fn settle_neighbor_restore_on_identity_change(&self);
    fn rearm_neighbor_restore_startup(&self);
    #[cfg(test)]
    fn neighbor_restore_waiting_count_for_test(&self) -> usize;
    #[cfg(test)]
    fn neighbor_restore_waiting_contains_for_test(&self, tab_id: &str) -> bool;
    fn carry_neighbor_restore_grant(
        &self,
        tab_id: &str,
        old_nonce: &str,
        new_nonce: &str,
    ) -> std::result::Result<(), String>;
    fn configure_neighbor_launch_access(
        &self,
        provider: &str,
        access: MachineAccess,
        params: &mut crate::service::SpawnAgentParams,
    ) -> std::result::Result<(), String>;
    fn validate_neighbor_bound_launch(
        &self,
        tab_id: &str,
        permission: &Permission,
        cwd: &str,
    ) -> std::result::Result<(), String>;
    fn neighbor_concierge_sandbox(
        &self,
        provider: &str,
        access: MachineAccess,
    ) -> std::result::Result<Option<String>, String>;
    fn neighbor_permission_projection(
        &self,
        metadata: &Metadata,
        friendship: &str,
        permission: &Permission,
        settings: &Settings,
    ) -> Result<codeterm_neighbors::responses::NeighborPermission>;
}

impl NeighborsExt for ServiceContext {
    fn clear_neighbor_friend_restore_grants(&self, uid: &str, friendship: &str) {
        self.neighbor_cell()
            .restore_grants
            .lock()
            .retain(|_, grant| grant.uid != uid || grant.friendship != friendship);
    }
    #[cfg(test)]
    fn clear_neighbor_restore_grants(&self, uid: &str) {
        self.neighbor_cell()
            .restore_grants
            .lock()
            .retain(|_, grant| grant.uid != uid);
    }

    fn remember_neighbor_restore_grant(&self, tab_id: &str, access: MachineAccess) {
        if let Some(grant) = self.neighbor_restore_grant(tab_id, access) {
            self.neighbor_cell()
                .restore_grants
                .lock()
                .insert(tab_id.into(), grant);
        }
    }

    fn neighbor_restore_grant(&self, tab_id: &str, access: MachineAccess) -> Option<RestoreGrant> {
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id)?;
        let authority = tab.neighbor_authority.as_ref()?;
        if authority.root_tab_id.is_some() {
            return None;
        }
        let nonce = tab.session_binding_nonce.as_ref()?;
        Some(RestoreGrant {
            generation: self.neighbor_history_generation(),
            uid: authority.uid.clone(),
            friendship: authority.friendship_id.clone(),
            nonce: nonce.clone(),
            access,
        })
    }

    fn refresh_neighbor_restore_grants(
        &self,
        uid: &str,
        settings: &Settings,
        before_publish: impl FnOnce(),
    ) {
        let replacement: Vec<_> = settings
            .bindings
            .iter()
            .filter_map(|(friendship, tab)| {
                self.tag_neighbor_root(uid, friendship, tab).ok()?;
                let access = settings.permissions.get(friendship)?.machine_access;
                self.neighbor_restore_grant(tab, access)
                    .map(|grant| (tab.clone(), grant))
            })
            .collect();
        before_publish();
        let mut grants = self.neighbor_cell().restore_grants.lock();
        grants.retain(|_, grant| grant.uid != uid);
        grants.extend(replacement);
        drop(grants);
        self.notify_neighbor_restore_ready(Some(uid));
    }

    fn prepare_neighbor_restore_grant(
        &self,
        tab_id: &str,
        provider: &str,
        params: &crate::service::SpawnAgentParams,
    ) -> std::result::Result<(), String> {
        if params.neighbor_authority.is_none() {
            return Ok(());
        }
        self.require_neighbor_concierge_receiver(
            &params.neighbor_authority.as_ref().unwrap().friendship_id,
        )
        .map_err(|error| error.to_string())?;
        let matches = self
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| tab.neighbor_authority == params.neighbor_authority);
        if !matches
            || params.skip_permissions.is_none()
            || params.skip_permissions == Some(true)
                && !params.permission_bypass_requested(provider)
        {
            return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string());
        }
        let access = match params.neighbor_machine_access {
            Some(access) => access,
            None => self.neighbor_restore_access(tab_id)?,
        };
        if (access == MachineAccess::Full) != params.permission_bypass_requested(provider) {
            return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string());
        }
        self.remember_neighbor_restore_grant(tab_id, access);
        Ok(())
    }

    fn require_neighbor_restore_grant(
        &self,
        tab_id: &str,
        bypass: bool,
    ) -> std::result::Result<(), String> {
        let mux = self.mux.read();
        let Some(tab) = mux.get_tab(tab_id) else {
            return Ok(());
        };
        let Some(authority) = &tab.neighbor_authority else {
            return Ok(());
        };
        self.require_neighbors_enabled()
            .map_err(|error| error.to_string())?;
        self.require_neighbor_concierge_receiver(&authority.friendship_id)
            .map_err(|error| error.to_string())?;
        let root = authority.root_tab_id.as_deref().unwrap_or(tab_id);
        let nonce = mux
            .get_tab(root)
            .and_then(|tab| tab.session_binding_nonce.as_deref());
        let grants = self.neighbor_cell().restore_grants.lock();
        if grants.get(root).is_some_and(|grant| {
            grant.matches(authority, nonce, self.neighbor_history_generation(), bypass)
        }) {
            Ok(())
        } else {
            Err(codeterm_neighbors::Error::RestoreGrantRequired.to_string())
        }
    }

    fn admit_neighbor_restore_wake(
        &self,
        tab_id: &str,
        bypass: bool,
    ) -> std::result::Result<codeterm_service_core::ports::neighbors::NeighborWakeAdmission, String>
    {
        use codeterm_service_core::ports::neighbors::NeighborWakeAdmission;
        let queue = &self.neighbor_cell().restore_wake_queue;
        if codeterm_service_core::crash::shutdown::is_shutting_down() {
            let mut state = queue.state.lock();
            state.waiting.clear();
            return Err("Daemon is shutting down".into());
        }
        let authority_uid = {
            let mux = self.mux.read();
            mux.get_tab(tab_id)
                .and_then(|tab| tab.neighbor_authority.as_ref())
                .map(|authority| authority.uid.clone())
        };
        let Some(authority_uid) = authority_uid else {
            queue.state.lock().waiting.remove(tab_id);
            return Ok(NeighborWakeAdmission::Ready);
        };
        loop {
            let seq_before = queue.state.lock().seq;
            match self.require_neighbor_restore_grant(tab_id, bypass) {
                Ok(()) => {
                    queue.state.lock().waiting.remove(tab_id);
                    return Ok(NeighborWakeAdmission::Ready);
                }
                Err(reason) => {
                    let current_gen = self.neighbor_history_generation();
                    let mut state = queue.state.lock();
                    if state.seq != seq_before {
                        continue;
                    }
                    let settled = state.settled_generation == Some(current_gen);
                    let grants_loaded = state.grants_loaded_uids.contains(&authority_uid);
                    if !settled && is_pending_neighbor_status(&reason, grants_loaded) {
                        state.waiting.insert(tab_id.to_owned());
                        return Ok(NeighborWakeAdmission::WaitingForNeighbors(reason));
                    }
                    state.waiting.remove(tab_id);
                    let effective = if settled && reason.starts_with("receiver_status_unknown:") {
                        state.settled_reason.clone().unwrap_or_else(|| {
                            codeterm_neighbors::Error::RestoreGrantRequired.to_string()
                        })
                    } else {
                        reason
                    };
                    return Err(effective);
                }
            }
        }
    }

    fn forget_neighbor_restore_wake(&self, tab_id: &str) {
        self.neighbor_cell()
            .restore_wake_queue
            .state
            .lock()
            .waiting
            .remove(tab_id);
    }

    fn forget_all_neighbor_restore_wakes(&self) {
        let mut state = self.neighbor_cell().restore_wake_queue.state.lock();
        state.waiting.clear();
        state.in_flight.clear();
    }

    fn notify_neighbor_restore_ready(&self, uid: Option<&str>) {
        {
            let mut state = self.neighbor_cell().restore_wake_queue.state.lock();
            state.seq = state.seq.wrapping_add(1);
            if let Some(uid) = uid {
                state.grants_loaded_uids.insert(uid.to_owned());
            }
        }
        reconcile_neighbor_restore_waiters(self);
    }

    fn settle_neighbor_restore_startup(&self, uid: Option<&str>, reason: Option<String>) {
        let current_gen = self.neighbor_history_generation();
        {
            let mut state = self.neighbor_cell().restore_wake_queue.state.lock();
            state.seq = state.seq.wrapping_add(1);
            if let Some(uid) = uid {
                state.grants_loaded_uids.insert(uid.to_owned());
            }
            state.settled_generation = Some(current_gen);
            state.settled_reason = reason;
        }
        reconcile_neighbor_restore_waiters(self);
    }

    fn settle_neighbor_restore_on_identity_change(&self) {
        let drained: Vec<String> = {
            let mut state = self.neighbor_cell().restore_wake_queue.state.lock();
            state.seq = state.seq.wrapping_add(1);
            state.grants_loaded_uids.clear();
            state.settled_generation = None;
            state.settled_reason = None;
            std::mem::take(&mut state.waiting).into_iter().collect()
        };
        if codeterm_service_core::crash::shutdown::is_shutting_down() {
            return;
        }
        let reason = codeterm_neighbors::Error::SessionRevoked.to_string();
        for tab_id in drained {
            if self
                .mux
                .read()
                .get_tab(&tab_id)
                .is_some_and(|tab| tab.frozen)
            {
                self.record_wake_failure(&tab_id, &reason);
            }
        }
    }

    fn rearm_neighbor_restore_startup(&self) {
        let mut state = self.neighbor_cell().restore_wake_queue.state.lock();
        state.seq = state.seq.wrapping_add(1);
        state.settled_generation = None;
        state.settled_reason = None;
    }

    #[cfg(test)]
    fn neighbor_restore_waiting_count_for_test(&self) -> usize {
        self.neighbor_cell()
            .restore_wake_queue
            .state
            .lock()
            .waiting
            .len()
    }

    #[cfg(test)]
    fn neighbor_restore_waiting_contains_for_test(&self, tab_id: &str) -> bool {
        self.neighbor_cell()
            .restore_wake_queue
            .state
            .lock()
            .waiting
            .contains(tab_id)
    }

    fn carry_neighbor_restore_grant(
        &self,
        tab_id: &str,
        old_nonce: &str,
        new_nonce: &str,
    ) -> std::result::Result<(), String> {
        let mux = self.mux.read();
        let tab = mux
            .get_tab(tab_id)
            .ok_or("Neighbor launch tab is missing")?;
        let Some(authority) = &tab.neighbor_authority else {
            return Ok(());
        };
        let bypass = tab.restorable_launch.permission_bypass_requested;
        if authority.root_tab_id.is_some() {
            drop(mux);
            return self.require_neighbor_restore_grant(tab_id, bypass);
        }
        self.require_neighbor_concierge_receiver(&authority.friendship_id)
            .map_err(|error| error.to_string())?;
        let mut grants = self.neighbor_cell().restore_grants.lock();
        let grant = grants.get_mut(tab_id).filter(|grant| {
            tab.session_binding_nonce.as_deref() == Some(new_nonce)
                && grant.matches(
                    authority,
                    Some(old_nonce),
                    self.neighbor_history_generation(),
                    bypass,
                )
        });
        match grant {
            Some(grant) => {
                grant.nonce = new_nonce.into();
                Ok(())
            }
            None => Err(codeterm_neighbors::Error::RestoreGrantRequired.to_string()),
        }
    }

    fn configure_neighbor_launch_access(
        &self,
        provider: &str,
        access: MachineAccess,
        params: &mut crate::service::SpawnAgentParams,
    ) -> std::result::Result<(), String> {
        let authorization = crate::service::permission_policy::authorize_permission_bypass(
            &self.agent_registry,
            provider,
            access == MachineAccess::Full,
        );
        if access == MachineAccess::Full && authorization.is_none() {
            return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string());
        }
        params.neighbor_machine_access = Some(access);
        params.skip_permissions = Some(authorization.is_some());
        params.permission_bypass_authorization = authorization;
        Ok(())
    }

    fn validate_neighbor_bound_launch(
        &self,
        tab_id: &str,
        permission: &Permission,
        cwd: &str,
    ) -> std::result::Result<(), String> {
        let (provider, actual_cwd, policy, bypass) = {
            let mux = self.mux.read();
            let tab = mux.get_tab(tab_id).ok_or("Neighbor concierge is missing")?;
            (
                tab.agent_type
                    .clone()
                    .ok_or("Neighbor concierge has no provider")?,
                tab.cwd.clone(),
                tab.restorable_launch.execution_sandbox.clone(),
                tab.restorable_launch.permission_bypass_requested,
            )
        };
        if (permission.machine_access == MachineAccess::Full) != bypass {
            return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string());
        }
        let sandbox = self.neighbor_concierge_sandbox(&provider, permission.machine_access)?;
        let effective_access = match sandbox.as_deref() {
            Some("read-only") => MachineAccess::ReadOnly,
            Some(_) => MachineAccess::Folder,
            None => MachineAccess::Full,
        };
        let intent = policy.as_ref().map(|policy| policy.intent.clone());
        if !bound_launch_matches(actual_cwd.as_deref(), intent, effective_access, cwd) {
            return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string());
        }
        let mode = if effective_access == MachineAccess::ReadOnly
            && crate::service::agent_runtime::engine::requested(self, &provider)
        {
            self.agent_registry
                .with_provider(&provider, |provider| {
                    provider
                        .execution_sandbox_capability()
                        .and_then(|capability| capability.runtime_read_only_writable_roots_mode)
                })
                .flatten()
        } else {
            None
        };
        if mode.is_some() || effective_access == MachineAccess::Folder {
            let pad = self
                .ensure_agent_pad(tab_id)?
                .path()
                .canonicalize()
                .map_err(|error| error.to_string())?;
            let root = pad
                .to_str()
                .map(codeterm_paths::strip_verbatim_prefix)
                .ok_or("Neighbor AgentPad must be Unicode")?;
            if !policy.as_ref().is_some_and(|policy| {
                mode.as_ref()
                    .is_none_or(|mode| policy.runtime_mode.as_deref() == Some(mode.as_str()))
                    && policy.writable_roots == [root]
            }) {
                return Err(codeterm_neighbors::Error::MachineAccessUnsupported.to_string());
            }
        }
        Ok(())
    }

    fn neighbor_concierge_sandbox(
        &self,
        provider: &str,
        access: MachineAccess,
    ) -> std::result::Result<Option<String>, String> {
        let runtime = crate::service::agent_runtime::engine::requested(self, provider);
        let capability = self
            .agent_registry
            .with_provider(provider, |provider| provider.execution_sandbox_capability())
            .flatten()
            .unwrap_or_default();
        sandbox_label(
            &capability,
            crate::agent::provider::current_platform_tag(),
            runtime,
            access,
        )
    }

    fn neighbor_permission_projection(
        &self,
        metadata: &Metadata,
        friendship: &str,
        permission: &Permission,
        settings: &Settings,
    ) -> Result<codeterm_neighbors::responses::NeighborPermission> {
        let own = metadata.friend_folder(friendship)?;
        let requested = permission
            .folder
            .clone()
            .unwrap_or_else(|| own.to_string_lossy().into_owned());
        let (cwd, sandbox) = {
            let mux = self.mux.read();
            settings
                .bindings
                .get(friendship)
                .and_then(|id| mux.get_tab(id))
                .map(|tab| {
                    (
                        tab.cwd.clone(),
                        tab.restorable_launch.execution_sandbox.clone(),
                    )
                })
                .unwrap_or_default()
        };
        let folder = cwd.unwrap_or(requested);
        use codeterm_neighbors::responses::{
            FolderEnforcement, FolderNetwork, FolderReads, FolderWrites, NeighborPermission,
        };
        let (writes, note) = match sandbox {
            Some(policy) => {
                let roots = if policy.writable_roots.is_empty() { String::new() }
                    else { format!(" Additional host writable roots: {}.", policy.writable_roots.join(", ")) };
                let pad_only = policy.intent == ExecutionIntent::ReadOnly && !policy.writable_roots.is_empty();
                let writes = if pad_only { "Only this concierge's own AgentPad is writable; the friend folder and other files are read-only." }
                    else if policy.intent == ExecutionIntent::ReadOnly { "Filesystem writes are disabled by the provider sandbox." }
                    else { "Writes are limited to the folder by the provider sandbox." };
                (if pad_only { FolderWrites::PadOnly } else { FolderWrites::ProviderSandbox }, format!("{writes}{roots} Reads are not confined on {}.", std::env::consts::OS))
            }
            None => (if permission.machine_access == MachineAccess::Full { FolderWrites::Unrestricted } else { FolderWrites::Advisory }, format!("This provider has no active OS filesystem sandbox on {}. Non-Full native file tools use launch-scoped grants (own pad for read-only; folder plus pad for folder access). OS reads and writes are not confined.", std::env::consts::OS)),
        };
        Ok(NeighborPermission {
            permission: permission.clone(),
            initial_context_digest: settings
                .initial_context_digest(friendship)
                .map(str::to_owned),
            effective_folder: folder,
            folder_enforcement: FolderEnforcement {
                writes,
                reads: FolderReads::NotConfined,
                network: FolderNetwork::NotConfined,
                note,
            },
        })
    }
}

fn bound_launch_matches(
    cwd: Option<&str>,
    intent: Option<ExecutionIntent>,
    access: MachineAccess,
    expected_cwd: &str,
) -> bool {
    let expected = match access {
        MachineAccess::ReadOnly => Some(ExecutionIntent::ReadOnly),
        MachineAccess::Folder => Some(ExecutionIntent::Mutating),
        MachineAccess::Full => None,
        MachineAccess::None => return false,
    };
    cwd == Some(expected_cwd) && intent == expected
}

#[cfg(test)]
pub mod tests;

#[cfg(test)]
pub mod refresh_tests;
