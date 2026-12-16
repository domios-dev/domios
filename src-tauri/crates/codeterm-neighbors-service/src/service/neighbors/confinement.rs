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

pub const NEIGHBOR_RESTORE_WAIT_BOUND: std::time::Duration = std::time::Duration::from_secs(30);

pub struct RestoreWakeGate {
    state: parking_lot::Mutex<RestoreWakeState>,
    changed: parking_lot::Condvar,
}

impl Default for RestoreWakeGate {
    fn default() -> Self {
        Self {
            state: parking_lot::Mutex::new(RestoreWakeState::default()),
            changed: parking_lot::Condvar::new(),
        }
    }
}

#[derive(Default)]
struct RestoreWakeState {
    seq: u64,
    grants_loaded_uids: std::collections::HashSet<String>,
    deferred_tabs: std::collections::BTreeSet<String>,
    #[cfg(test)]
    waiters: usize,
    #[cfg(test)]
    checks: usize,
    #[cfg(test)]
    wait_bound_override: Option<std::time::Duration>,
}

/// "Not yet" neighbor reasons must wait for startup/refresh instead of permanently
/// failing a concierge wake. Known refusals (elsewhere, not chosen, revoked grant)
/// settle immediately.
fn is_pending_neighbor_status(reason: &str, grants_loaded: bool) -> bool {
    reason.starts_with("receiver_status_unknown:")
        || reason.starts_with("receiver_revision_stale:")
        || (!grants_loaded && reason.starts_with("neighbor_restore_grant_required:"))
}

fn is_deferred_neighbor_failure(reason: Option<&str>) -> bool {
    match reason {
        None => true,
        Some(text) => {
            text.starts_with("receiver_status_unknown:")
                || text.starts_with("receiver_revision_stale:")
                || text.starts_with("neighbor_restore_grant_required:")
        }
    }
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
    fn wait_for_neighbor_restore_grant(
        &self,
        tab_id: &str,
        bypass: bool,
    ) -> std::result::Result<(), String>;
    fn notify_neighbor_restore_ready(&self, uid: Option<&str>);
    fn reset_neighbor_restore_grants_loaded(&self);
    #[cfg(test)]
    fn set_neighbor_restore_wait_bound_for_test(&self, bound: Option<std::time::Duration>);
    #[cfg(test)]
    fn neighbor_restore_waiter_count_for_test(&self) -> usize;
    #[cfg(test)]
    fn neighbor_restore_check_count_for_test(&self) -> usize;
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

    fn wait_for_neighbor_restore_grant(
        &self,
        tab_id: &str,
        bypass: bool,
    ) -> std::result::Result<(), String> {
        let authority_uid = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return Ok(());
            };
            let Some(authority) = &tab.neighbor_authority else {
                return Ok(());
            };
            authority.uid.clone()
        };
        let gate = &self.neighbor_cell().restore_wake_gate;
        #[cfg(test)]
        let bound = gate
            .state
            .lock()
            .wait_bound_override
            .unwrap_or(NEIGHBOR_RESTORE_WAIT_BOUND);
        #[cfg(not(test))]
        let bound = NEIGHBOR_RESTORE_WAIT_BOUND;
        let deadline = std::time::Instant::now() + bound;
        loop {
            let (observed_seq, grants_loaded) = {
                #[cfg(test)]
                let mut state = gate.state.lock();
                #[cfg(not(test))]
                let state = gate.state.lock();
                #[cfg(test)]
                {
                    state.checks += 1;
                }
                (state.seq, state.grants_loaded_uids.contains(&authority_uid))
            };
            match self.require_neighbor_restore_grant(tab_id, bypass) {
                Ok(()) => {
                    gate.state.lock().deferred_tabs.remove(tab_id);
                    return Ok(());
                }
                Err(reason) if !is_pending_neighbor_status(&reason, grants_loaded) => {
                    gate.state.lock().deferred_tabs.remove(tab_id);
                    return Err(reason);
                }
                Err(reason) => {
                    let mut state = gate.state.lock();
                    if state.seq != observed_seq {
                        continue;
                    }
                    #[cfg(test)]
                    {
                        state.waiters += 1;
                    }
                    let timed_out = gate.changed.wait_until(&mut state, deadline).timed_out();
                    #[cfg(test)]
                    {
                        state.waiters -= 1;
                    }
                    if timed_out {
                        if state.seq != observed_seq {
                            continue;
                        }
                        state.deferred_tabs.insert(tab_id.to_owned());
                        return Err(reason);
                    }
                }
            }
        }
    }

    fn notify_neighbor_restore_ready(&self, uid: Option<&str>) {
        let gate = &self.neighbor_cell().restore_wake_gate;
        let (candidates, loaded_uids) = {
            let mut state = gate.state.lock();
            state.seq = state.seq.wrapping_add(1);
            if let Some(uid) = uid {
                state.grants_loaded_uids.insert(uid.to_owned());
            }
            gate.changed.notify_all();
            let candidates: Vec<String> = state.deferred_tabs.iter().cloned().collect();
            let loaded_uids = state.grants_loaded_uids.clone();
            (candidates, loaded_uids)
        };
        if candidates.is_empty() {
            return;
        }
        let mut to_wake = Vec::new();
        for tab_id in candidates {
            let info = {
                let mux = self.mux.read();
                mux.get_tab(&tab_id).and_then(|tab| {
                    if !tab.frozen || !is_deferred_neighbor_failure(tab.boot_failure_reason.as_deref()) {
                        return None;
                    }
                    let authority = tab.neighbor_authority.as_ref()?;
                    Some((authority.uid.clone(), authority.friendship_id.clone()))
                })
            };
            let Some((tab_uid, friendship_id)) = info else {
                gate.state.lock().deferred_tabs.remove(&tab_id);
                continue;
            };
            let Some(receiver) = self.neighbor_friend_receiver(&friendship_id) else {
                continue;
            };
            if receiver.receiving_here() && !loaded_uids.contains(&tab_uid) {
                continue;
            }
            if gate.state.lock().deferred_tabs.remove(&tab_id) {
                to_wake.push(tab_id);
            }
        }
        for tab_id in to_wake {
            let svc = self.clone();
            let _ = std::thread::Builder::new()
                .name("neighbor-deferred-wake".into())
                .spawn(move || {
                    if let Err(error) = svc.wake_tab_on_request(&tab_id) {
                        log::debug!("[tab-wake] deferred neighbor wake tab={tab_id}: {error}");
                    }
                });
        }
    }

    fn reset_neighbor_restore_grants_loaded(&self) {
        let gate = &self.neighbor_cell().restore_wake_gate;
        let mut state = gate.state.lock();
        state.grants_loaded_uids.clear();
        state.seq = state.seq.wrapping_add(1);
    }

    #[cfg(test)]
    fn set_neighbor_restore_wait_bound_for_test(&self, bound: Option<std::time::Duration>) {
        self.neighbor_cell()
            .restore_wake_gate
            .state
            .lock()
            .wait_bound_override = bound;
    }

    #[cfg(test)]
    fn neighbor_restore_waiter_count_for_test(&self) -> usize {
        self.neighbor_cell()
            .restore_wake_gate
            .state
            .lock()
            .waiters
    }

    #[cfg(test)]
    fn neighbor_restore_check_count_for_test(&self) -> usize {
        self.neighbor_cell()
            .restore_wake_gate
            .state
            .lock()
            .checks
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
