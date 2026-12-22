//! Account Mesh composition: registry, protected key, lifecycle state, transport and local facade.

use super::account::AccountCell;
use super::ServiceContext;
use crate::prelude::*;
use async_trait::async_trait;
use codeterm_account::account_mesh::callable::{CallableRegistry, HttpCallable};
use codeterm_account::account_mesh::wire::{
    MeshEndpoint, MeshTarget, RevokedResult, UpdatedResult,
};
use codeterm_account::account_mesh::{
    AccountMesh, AccountMeshConfig, AccountMeshPorts, AccountMeshRecord, AccountMeshRefusal,
    AccountMeshStore, AccountMeshView, EndpointSource, EnrollTrigger, FileAccountMeshStore,
    LifecycleState, MembershipTrust, MeshRegistry, MeshTransport, Presence, SessionSource,
    SystemClock, UnavailableRegistry,
};
use codeterm_account::Session;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::{watch, OnceCell};

pub mod authority;
pub mod presence;
pub mod reconcile;
pub mod remove;
pub mod stale;
pub mod tailnet;
pub use authority::{mesh_state, AccountAuthority};
pub use remove::{
    AccountMeshRemoveOutcome, AmbiguousMachineMatch, RemoveTargetError, RemovedResultView,
};
pub use stale::{RemoveStaleResultView, RemoveStaleRowStatus, RemoveStaleRowView, StaleReason};

#[cfg(test)]
pub mod tests;

pub const ACCOUNT_MESH_CHANGED: &str = "account-mesh-changed";

#[derive(Default)]
pub struct AccountMeshCell(OnceCell<Arc<AccountMeshService>>);

impl AccountMeshCell {
    pub(crate) fn get(&self) -> Option<&Arc<AccountMeshService>> {
        self.0.get()
    }
}

pub struct AccountMeshService {
    installation_id: String,
    pub mesh: Arc<AccountMesh>,
    listener: Arc<ListenerEndpoint>,
    mesh_state: watch::Sender<codeterm_mesh::account_mesh::AccountMeshState>,
    restored: AtomicBool,
    refresh_tasks: parking_lot::Mutex<(bool, Vec<tokio::task::AbortHandle>)>,
}

impl AccountMeshService {
    /// Latest account state for the Mesh gate; every account transition replaces it.
    pub fn mesh_states(&self) -> watch::Receiver<codeterm_mesh::account_mesh::AccountMeshState> {
        self.mesh_state.subscribe()
    }

    pub fn authority(&self) -> Arc<AccountAuthority> {
        Arc::new(AccountAuthority(self.mesh.clone()))
    }

    pub(crate) fn shutdown_refresh_tasks(&self) {
        let mut tasks = self.refresh_tasks.lock();
        tasks.0 = true;
        for handle in tasks.1.drain(..) {
            handle.abort();
        }
    }
}

pub struct AccountSessions(
    Weak<OnceCell<Arc<codeterm_account::Account>>>,
    Weak<watch::Sender<u64>>,
);
fn session_refusal(error: codeterm_account::Error) -> AccountMeshRefusal {
    match error {
        codeterm_account::Error::Credentials => AccountMeshRefusal::Unauthenticated,
        _ => AccountMeshRefusal::Unavailable,
    }
}
#[async_trait]
impl SessionSource for AccountSessions {
    async fn session(&self) -> Result<Option<Session>, AccountMeshRefusal> {
        let owner = self.0.upgrade().ok_or(AccountMeshRefusal::Unavailable)?;
        let account = owner.get().ok_or(AccountMeshRefusal::Unauthenticated)?;
        account.current_session().await.map_err(session_refusal)
    }

    async fn refresh(&self) -> Result<Option<Session>, AccountMeshRefusal> {
        let owner = self.0.upgrade().ok_or(AccountMeshRefusal::Unavailable)?;
        let account = owner.get().ok_or(AccountMeshRefusal::Unauthenticated)?;
        account.fresh_session().await.map_err(session_refusal)
    }
}

#[async_trait]
impl codeterm_account::account_mesh::callable::CallableSessionValidator for AccountSessions {
    async fn retired(&self, expected: &Session) {
        let Some(owner) = self.1.upgrade() else {
            return;
        };
        let mut changes = owner.subscribe();
        drop(owner);
        loop {
            if !codeterm_account::account_mesh::callable::CallableSessionValidator::current(
                self, expected,
            )
            .await
            {
                return;
            }
            if changes.changed().await.is_err() {
                return;
            }
        }
    }

    async fn current(&self, expected: &Session) -> bool {
        let Some(owner) = self.0.upgrade() else {
            return false;
        };
        let Some(account) = owner.get() else {
            return false;
        };
        account.session().await.is_some_and(|session| {
            session.identity.uid == expected.identity.uid
                && session.login_generation == expected.login_generation
        })
    }
}

#[derive(Default)]
pub struct ListenerEndpoint(Mutex<Option<MeshEndpoint>>);
impl EndpointSource for ListenerEndpoint {
    fn ready_endpoint(&self) -> Option<MeshEndpoint> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
}

pub struct TransportBridge {
    installation_id: String,
    service: Weak<ServiceContext>,
    mesh_state: watch::Sender<codeterm_mesh::account_mesh::AccountMeshState>,
}
#[async_trait]
impl MeshTransport for TransportBridge {
    fn peers_reachable(&self) -> bool {
        self.service
            .upgrade()
            .and_then(|service| {
                service.try_ext::<crate::MeshStateHandle>().map(|mesh| {
                    let manager = mesh.lock();
                    manager
                        .account_mesh_pairs()
                        .iter()
                        .filter_map(|peer| peer.installation_id.as_deref())
                        .any(|id| manager.has_healthy_connection(id))
                })
            })
            .unwrap_or(false)
    }

    async fn endpoint_changed(
        &self,
        endpoint: Option<MeshEndpoint>,
        sequence: u64,
        membership: &str,
    ) -> bool {
        let Some(service) = self.service.upgrade() else {
            return false;
        };
        if !service.configuration().mesh.enabled {
            return false;
        }
        let Some(mesh) = service.try_ext::<crate::MeshStateHandle>().cloned() else {
            return false;
        };
        let endpoint =
            endpoint.map(
                |endpoint| codeterm_mesh::endpoint_gossip::EndpointAddress::Tailnet {
                    tailnet_ip: endpoint.ip().to_string(),
                    api_port: endpoint.port(),
                },
            );
        let record = mesh
            .lock()
            .sign_endpoint_record(endpoint, sequence, membership);
        let Ok(record) = record else {
            return false;
        };
        codeterm_mesh::presence_notice::broadcast_endpoint_record(&mesh, record).await;
        true
    }

    async fn registry_changed(&self, snapshot: &codeterm_entitlements::DetachedGrant) {
        if let Some(service) = self.service.upgrade() {
            if service.configuration().mesh.enabled {
                if let Some(mesh) = service.try_ext::<crate::MeshStateHandle>().cloned() {
                    codeterm_mesh::presence_notice::broadcast_registry_snapshot(&mesh, snapshot)
                        .await;
                }
            }
        }
    }
    async fn presence_changed(&self, metadata_revision: u64) {
        presence::notify(&self.service, metadata_revision).await;
    }
    async fn apply(&self, state: &LifecycleState) {
        let projected = mesh_state(state);
        if let Some(service) = self.service.upgrade() {
            if let Some(mesh) = service.try_ext::<crate::MeshStateHandle>().cloned() {
                let mut manager = mesh.lock();
                manager.apply_account_state(projected.clone());
                manager.signed_registry = state
                    .signed_registry
                    .as_ref()
                    .map(|snapshot| snapshot.grant.clone());
                let own = self.installation_id.as_str();
                manager.registry_names = current_registry_names(state);
                manager.account_installations = state.registry.as_ref().map(|registry| registry.rows.iter()
                    .filter(|row| row.installation_id != own)
                    .map(|row| codeterm_mesh::types::AccountInstallation {
                        installation_id: row.installation_id.clone(), name: row.display_name.clone().unwrap_or_else(|| "Unnamed machine".into()),
                        active: row.active, signed_out: row.presence == codeterm_account::account_mesh::wire::RegistryPresence::SignedOut,
                        membership_expires_at: row.membership_expires_at, endpoint_expires_at: row.endpoint.as_ref().map(|endpoint| endpoint.expires_at),
                        instance_id: None, online: false,
                    }).collect()).unwrap_or_default();
            }
            service.ui.emit(
                ACCOUNT_MESH_CHANGED,
                serde_json::json!({ "account_epoch": state.account_epoch }),
            );
        }
        publish_mesh_state(&self.mesh_state, projected);
    }
    async fn installation_revoked(&self, _installation_id: &str) {
        presence::notify_registry(&self.service).await;
    }
}

pub use codeterm_mesh::types::RegistryMachineName;

fn current_registry_names(state: &LifecycleState) -> Vec<RegistryMachineName> {
    state
        .signed_registry
        .as_ref()
        .filter(|registry| state.signed_in_account() == Some(registry.account_id.as_str()))
        .map(|registry| {
            registry
                .rows
                .iter()
                .map(|row| RegistryMachineName {
                    installation_id: row.installation_id.clone(),
                    admitted_at: row.admitted_at,
                    display_name: row.display_name.clone(),
                    active: row.active,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `account_mesh_state`: account-owned fields plus authenticated runtime connections.
#[derive(Clone, Debug, Serialize)]
pub struct AccountMeshSnapshot {
    pub local_installation_id: String,
    #[serde(flatten)]
    pub view: AccountMeshView,
    pub pairs: Vec<serde_json::Value>,
    pub registry_names: Vec<RegistryMachineName>,
    pub connections: Vec<codeterm_mesh::manager::PeerConnection>,
}

fn view_with_peer_memberships(
    state: &LifecycleState,
    manager: &codeterm_mesh::MeshManager,
) -> AccountMeshView {
    let mut view = state.view();
    if state.account_epoch != manager.account_state().account_epoch
        || state.signed_in_account() != manager.account_state().signed_in_account()
    {
        return view;
    }
    if let Some(registry) = view.registry.as_mut() {
        let self_installation_id = view
            .self_installation
            .as_ref()
            .map(|self_row| self_row.installation_id.as_str());
        for row in &mut registry.rows {
            if row.active
                && row.presence != codeterm_account::account_mesh::wire::RegistryPresence::SignedOut
            {
                let renewed = if self_installation_id == Some(row.installation_id.as_str()) {
                    view.membership_expires_at
                } else {
                    manager.peer_membership_expiry(&row.installation_id)
                };
                if let Some(expiry) = renewed {
                    row.membership_expires_at =
                        Some(row.membership_expires_at.unwrap_or(0).max(expiry));
                }
            }
        }
    }
    view
}

pub use codeterm_account::account_mesh::contracts::AccountMeshOutcome;

fn trust() -> Option<MembershipTrust> {
    Some(MembershipTrust::new(codeterm_entitlements::pinned()))
}

pub trait NeighborsExt {
    fn registry(&self) -> Arc<dyn MeshRegistry>;
    fn account_mesh(
        &self,
    ) -> impl std::future::Future<Output = Result<Arc<AccountMeshService>, String>> + Send;
    fn account_mesh_restored(&self);
    fn account_mesh_credentials_refreshed(&self, session: &Session);
    fn spawn_account_mesh_refresh(&self, trigger: EnrollTrigger);
    fn unlock_account_mesh_after_plan_change(&self);
    fn set_account_mesh_listener(
        &self,
        endpoint: Option<MeshEndpoint>,
    ) -> impl std::future::Future<Output = ()> + Send;
    fn account_mesh_snapshot(
        &self,
    ) -> impl std::future::Future<Output = Result<AccountMeshSnapshot, String>> + Send;
    fn sign_out_without_account_mesh(
        &self,
    ) -> impl std::future::Future<Output = Result<(), String>> + Send;
    fn account_mesh_pairs(&self) -> Vec<serde_json::Value>;
    fn start_account_mesh_transport(&self);
    fn account_mesh_enroll(
        &self,
    ) -> impl std::future::Future<Output = Result<AccountMeshOutcome<()>, String>> + Send;
    fn account_mesh_list(
        &self,
    ) -> impl std::future::Future<Output = Result<AccountMeshOutcome<()>, String>> + Send;
    fn account_mesh_rename_self(
        &self,
        expected_metadata_revision: u64,
        display_name: String,
    ) -> impl std::future::Future<Output = Result<AccountMeshOutcome<UpdatedResultView>, String>> + Send;
    fn account_mesh_revoke(
        &self,
        target: MeshTarget,
    ) -> impl std::future::Future<Output = Result<AccountMeshOutcome<RevokedResultView>, String>> + Send;
    fn account_mesh_remove(
        &self,
        machine: String,
    ) -> impl std::future::Future<Output = Result<AccountMeshRemoveOutcome, String>> + Send;
    fn account_mesh_remove_stale(
        &self,
        installation_ids: Option<Vec<String>>,
        older_than_days: Option<u64>,
        dry_run: bool,
    ) -> impl std::future::Future<Output = Result<AccountMeshOutcome<RemoveStaleResultView>, String>>
           + Send;
    fn account_mesh_session_revoke(
        &self,
        installation_id: Option<String>,
    ) -> impl std::future::Future<
        Output = Result<
            AccountMeshOutcome<codeterm_account::account_mesh::wire::SessionRevokedResult>,
            String,
        >,
    > + Send;
    fn account_mesh_acknowledge_limit(
        &self,
        request_id: &str,
    ) -> impl std::future::Future<Output = Result<bool, String>> + Send;
}

impl NeighborsExt for ServiceContext {
    fn registry(&self) -> Arc<dyn MeshRegistry> {
        let configured = self
            .ext::<crate::config::ConfigState>()
            .lock()
            .billing
            .get("endpoint")
            .and_then(|value| value.as_str())
            .map(str::to_owned);
        let endpoint =
            match codeterm_account::firebase_endpoints::configured_functions(configured.as_deref())
            {
                Ok(endpoint) => endpoint,
                Err(message) => {
                    log::error!("{message}");
                    return Arc::new(UnavailableRegistry);
                }
            };
        match endpoint.map(HttpCallable::new) {
            Some(Ok(transport)) => Arc::new(
                CallableRegistry::new(transport)
                    .with_validator(Arc::new(AccountSessions(
                        Arc::downgrade(&self.ext::<AccountCell>().0),
                        Arc::downgrade(&self.callable_admission_changes()),
                    )))
                    .with_revocations(self.session_revocations()),
            ),
            _ => Arc::new(UnavailableRegistry),
        }
    }

    async fn account_mesh(&self) -> Result<Arc<AccountMeshService>, String> {
        let cell = self
            .extensions
            .get_or_init::<AccountMeshCell>(AccountMeshCell::default);
        let service = cell
            .0
            .get_or_try_init(|| async {
                let installation_id = self.installation_id().await?;
                let listener = Arc::new(ListenerEndpoint::default());
                let mesh_state = watch::channel(Default::default()).0;
                let mesh = AccountMesh::new(
                    AccountMeshConfig {
                        installation_id: installation_id.clone(),
                        default_display_name: Some(self.configuration().mesh.instance_name.clone()),
                        trust: trust(),
                        call_deadline: Duration::from_secs(15),
                        withdrawal_deadline: Duration::from_secs(10),
                        schedule_leases: true,
                    },
                    AccountMeshPorts {
                        registry: self.registry(),
                        sessions: Arc::new(AccountSessions(
                            Arc::downgrade(&self.ext::<AccountCell>().0),
                            Arc::downgrade(&self.callable_admission_changes()),
                        )),
                        keys: self.account_credentials().await?,
                        store: Arc::new(FileAccountMeshStore::new(self.account_data_root()?)),
                        endpoint: listener.clone(),
                        transport: Arc::new(TransportBridge {
                            installation_id: installation_id.as_str().to_owned(),
                            service: self.weak_self(),
                            mesh_state: mesh_state.clone(),
                        }),
                        clock: Arc::new(SystemClock),
                    },
                );
                mesh.load().await;
                Ok::<_, String>(Arc::new(AccountMeshService {
                    installation_id: installation_id.as_str().to_owned(),
                    mesh,
                    listener,
                    mesh_state,
                    restored: AtomicBool::new(false),
                    refresh_tasks: Default::default(),
                }))
            })
            .await?;
        Ok(service.clone())
    }

    /// Signed-in restore enrolls once per process; later `account()` calls are cheap.
    fn account_mesh_restored(&self) {
        let Some(service) = self
            .extensions
            .try_get::<AccountMeshCell>()
            .and_then(|cell| cell.0.get())
        else {
            return;
        };
        if service.restored.swap(true, Ordering::AcqRel) {
            return;
        }
        if matches!(service.mesh.state().presence, Presence::SignedIn { .. }) {
            self.spawn_account_mesh_refresh(EnrollTrigger::Automatic);
        }
    }

    fn account_mesh_credentials_refreshed(&self, session: &Session) {
        let resumed = self
            .extensions
            .try_get::<AccountMeshCell>()
            .and_then(|cell| cell.0.get())
            .is_some_and(|service| service.mesh.credentials_refreshed(session));
        if resumed {
            self.spawn_account_mesh_refresh(EnrollTrigger::Automatic);
        }
    }

    /// Enrollment runs beside sign-in; its outcome never changes the sign-in result.
    fn spawn_account_mesh_refresh(&self, trigger: EnrollTrigger) {
        let Some(service) = self
            .extensions
            .try_get::<AccountMeshCell>()
            .and_then(|cell| cell.0.get())
            .cloned()
        else {
            return;
        };
        let mut tasks = service.refresh_tasks.lock();
        if tasks.0 {
            return;
        }
        tasks.1.retain(|handle| !handle.is_finished());
        let mesh = service.mesh.clone();
        let task = tokio::spawn(async move {
            let _ = mesh.refresh(trigger).await;
        });
        tasks.1.push(task.abort_handle());
    }

    /// A plan change may lift the machine limit: re-enroll so a locked machine reopens live.
    fn unlock_account_mesh_after_plan_change(&self) {
        let locked = self
            .extensions
            .try_get::<AccountMeshCell>()
            .and_then(|cell| cell.0.get())
            .is_some_and(|service| service.mesh.machine_limit_changed());
        if locked {
            self.spawn_account_mesh_refresh(EnrollTrigger::Lease);
        }
    }

    /// Transport reports the listener once it is reachable from the Tailnet, or `None`.
    async fn set_account_mesh_listener(&self, endpoint: Option<MeshEndpoint>) {
        let Ok(service) = self.account_mesh().await else {
            return;
        };
        let changed = {
            let mut current = service
                .listener
                .0
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let changed = *current != endpoint;
            *current = endpoint.clone();
            changed
        };
        if changed {
            self.spawn_account_mesh_refresh(EnrollTrigger::Network);
        }
    }

    async fn account_mesh_snapshot(&self) -> Result<AccountMeshSnapshot, String> {
        let service = self.account_mesh().await?;
        let state = service.mesh.state();
        let view = self
            .try_ext::<crate::MeshStateHandle>()
            .map(|mesh| view_with_peer_memberships(&state, &mesh.lock()))
            .unwrap_or_else(|| state.view());
        Ok(AccountMeshSnapshot {
            local_installation_id: service.installation_id.clone(),
            view,
            pairs: self.account_mesh_pairs(),
            registry_names: current_registry_names(&state),
            connections: self
                .try_ext::<crate::MeshStateHandle>()
                .map(|mesh| mesh.lock().connection_phases())
                .unwrap_or_default(),
        })
    }

    async fn sign_out_without_account_mesh(&self) -> Result<(), String> {
        let mesh = self.try_ext::<crate::MeshStateHandle>().cloned();
        let store: Arc<dyn AccountMeshStore> =
            Arc::new(FileAccountMeshStore::new(crate::paths::data_dir()));
        block_and_persist_sign_out(mesh, store).await
    }

    /// Saved pairs with their admission, joined from the Mesh transport.
    fn account_mesh_pairs(&self) -> Vec<serde_json::Value> {
        let Some(mesh) = self.try_ext::<crate::MeshStateHandle>() else {
            return Vec::new();
        };
        let pairs = mesh.lock().account_mesh_pairs();
        pairs
            .into_iter()
            .filter_map(|pair| serde_json::to_value(pair).ok())
            .collect()
    }

    /// Binds the Mesh gate to the account lifecycle and the ready listener to enrollment;
    /// each account state reaches the gate before connection reconciliation.
    fn start_account_mesh_transport(&self) {
        let Some(service) = self.weak_self().upgrade() else {
            return;
        };
        crate::async_runtime::spawn(async move {
            let Some(mesh) = service.try_ext::<crate::MeshStateHandle>().cloned() else {
                log::error!("[account-mesh] no Mesh state; Mesh traffic stays blocked");
                return;
            };
            let cloud = service.try_ext::<super::cloud_installation::CloudInstallation>();
            if cloud.is_none() {
                crate::async_runtime::spawn(tailnet::run(service.clone(), mesh.clone()));
            }
            let account_mesh = match service.account_mesh().await {
                Ok(account_mesh) => account_mesh,
                Err(error) => {
                    log::warn!(
                        "[account-mesh] unavailable; gating on the persisted sign-out: {error}"
                    );
                    let persisted = FileAccountMeshStore::new(crate::paths::data_dir())
                        .load()
                        .await;
                    mesh.lock()
                        .apply_account_state(fallback_mesh_state(persisted));
                    return;
                }
            };
            mesh.lock().bind_account_authority(account_mesh.authority());
            if let Some(cloud) = cloud {
                if let Err(error) = cloud.bind_lifecycle(account_mesh.mesh.clone()).await {
                    log::warn!(
                        "[account-mesh] persisted delegated admission unavailable: {error:?}"
                    );
                }
                return;
            }
            crate::async_runtime::spawn(push_account_mesh_listener(service.clone(), mesh.clone()));
            crate::async_runtime::spawn(reconcile::run(
                service.clone(),
                account_mesh.clone(),
                mesh.clone(),
            ));
            let mut states = account_mesh.mesh_states();
            loop {
                let state = states.borrow_and_update().clone();
                mesh.lock().apply_account_state(state);
                let previous = mesh.lock().account_mesh_pairs();
                let _ = codeterm_mesh::broadcast_announce(&mesh, None).await;
                if previous != mesh.lock().account_mesh_pairs() {
                    service
                        .ui
                        .emit(ACCOUNT_MESH_CHANGED, serde_json::Value::Null);
                }
                if states.changed().await.is_err() {
                    return;
                }
            }
        });
    }

    async fn account_mesh_enroll(&self) -> Result<AccountMeshOutcome<()>, String> {
        let service = self.account_mesh().await?;
        let result = service.mesh.refresh(EnrollTrigger::Explicit).await;
        let request_id = service
            .mesh
            .state()
            .limit_notice
            .as_ref()
            .filter(|notice| result == Err(notice.refusal))
            .map(|notice| notice.request_id.clone());
        Ok(AccountMeshOutcome::of(result, request_id))
    }

    async fn account_mesh_list(&self) -> Result<AccountMeshOutcome<()>, String> {
        let service = self.account_mesh().await?;
        Ok(AccountMeshOutcome::of(
            service.mesh.list().await.map(|_| ()),
            None,
        ))
    }

    async fn account_mesh_rename_self(
        &self,
        expected_metadata_revision: u64,
        display_name: String,
    ) -> Result<AccountMeshOutcome<UpdatedResultView>, String> {
        let service = self.account_mesh().await?;
        let result = service
            .mesh
            .rename_self(expected_metadata_revision, display_name)
            .await
            .map(UpdatedResultView::from);
        Ok(AccountMeshOutcome::of(result, None))
    }

    async fn account_mesh_revoke(
        &self,
        target: MeshTarget,
    ) -> Result<AccountMeshOutcome<RevokedResultView>, String> {
        let service = self.account_mesh().await?;
        let installation_id = target.installation_id.clone();
        let result = service
            .mesh
            .revoke(target)
            .await
            .map(RevokedResultView::from);
        if result.is_ok() {
            if let Some(mesh) = self.try_ext::<crate::MeshStateHandle>() {
                mesh.lock().remove_account_installation(&installation_id);
            }
        }
        Ok(AccountMeshOutcome::of(result, None))
    }

    async fn account_mesh_remove(
        &self,
        machine: String,
    ) -> Result<AccountMeshRemoveOutcome, String> {
        let service = self.account_mesh().await?;
        let local_installation_id = service.installation_id.clone();
        let (local_instance_id, pair_instances) = self
            .try_ext::<crate::MeshStateHandle>()
            .map(|mesh| {
                let manager = mesh.lock();
                let pairs = manager
                    .account_mesh_pairs()
                    .into_iter()
                    .filter_map(|pair| pair.installation_id.map(|id| (pair.instance_id, id)))
                    .collect::<Vec<_>>();
                (Some(manager.ident.identity.instance_id.clone()), pairs)
            })
            .unwrap_or((None, Vec::new()));

        let needs_list = {
            let state = service.mesh.state();
            match state.registry.as_ref() {
                None => true,
                Some(registry) if registry.cursor.is_some() => true,
                Some(registry) => matches!(
                    remove::resolve_remove_target(
                        &machine,
                        &local_installation_id,
                        local_instance_id.as_deref(),
                        &registry.rows,
                        &pair_instances,
                    ),
                    Err(RemoveTargetError::NotFound(_))
                ),
            }
        };
        if needs_list {
            if let Err(failure) = service.mesh.list().await {
                return Ok(AccountMeshRemoveOutcome::Outcome(AccountMeshOutcome::of(
                    Err(failure),
                    None,
                )));
            }
        }

        let rows = service
            .mesh
            .state()
            .registry
            .as_ref()
            .map(|registry| registry.rows.clone())
            .unwrap_or_default();
        let resolved = match remove::resolve_remove_target(
            &machine,
            &local_installation_id,
            local_instance_id.as_deref(),
            &rows,
            &pair_instances,
        ) {
            Ok(resolved) => resolved,
            Err(error) => return Ok(AccountMeshRemoveOutcome::Target(error)),
        };

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let connected_live = self
            .try_ext::<crate::MeshStateHandle>()
            .is_some_and(|mesh| {
                mesh.lock()
                    .has_healthy_connection(&resolved.row.installation_id)
            });
        let sign_out_first = remove::is_row_online(&resolved.row, connected_live, now);

        let result = service
            .mesh
            .remove(resolved.target, sign_out_first)
            .await
            .map(|removed| RemovedResultView {
                installation_id: removed.installation_id,
                display_name: resolved.row.display_name.or(Some(resolved.label)),
                slot_revision: removed.slot_revision,
                signed_out: removed.signed_out,
            });
        if let Ok(ref removed) = result {
            if let Some(mesh) = self.try_ext::<crate::MeshStateHandle>() {
                mesh.lock()
                    .remove_account_installation(&removed.installation_id);
            }
        }
        Ok(AccountMeshRemoveOutcome::Outcome(AccountMeshOutcome::of(
            result, None,
        )))
    }

    async fn account_mesh_remove_stale(
        &self,
        installation_ids: Option<Vec<String>>,
        older_than_days: Option<u64>,
        dry_run: bool,
    ) -> Result<AccountMeshOutcome<RemoveStaleResultView>, String> {
        let service = self.account_mesh().await?;
        let local_installation_id = service.installation_id.clone();

        if let Err(failure) = service.mesh.list_fresh().await {
            return Ok(AccountMeshOutcome::of(Err(failure), None));
        }

        let rows = service
            .mesh
            .state()
            .registry
            .as_ref()
            .map(|registry| registry.rows.clone())
            .unwrap_or_default();
        let (connected_live_ids, pair_bindings) = self
            .try_ext::<crate::MeshStateHandle>()
            .map(|mesh| {
                let manager = mesh.lock();
                let live: std::collections::HashSet<String> = rows
                    .iter()
                    .filter(|row| manager.has_healthy_connection(&row.installation_id))
                    .map(|row| row.installation_id.clone())
                    .collect();
                let mut bindings = manager.installation_instance_bindings();
                for pair in manager.account_mesh_pairs() {
                    if let Some(inst) = pair.installation_id {
                        bindings.push((inst, pair.instance_id));
                    }
                }
                (live, bindings)
            })
            .unwrap_or_default();
        let cloud_records = self.cloud_machines().list_records();
        let protected_cloud_ids =
            stale::protected_cloud_installation_ids(&cloud_records, &pair_bindings);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let labels = remove::disambiguated_labels(&rows);
        let row_map: std::collections::HashMap<
            &str,
            &codeterm_account::account_mesh::wire::MeshManagementRow,
        > = rows
            .iter()
            .map(|r| (r.installation_id.as_str(), r))
            .collect();

        let mut refused_cloud_rows: Vec<RemoveStaleRowView> = Vec::new();
        let mut excluded_cloud_count = 0usize;

        let candidates: Vec<(String, Option<String>, Option<StaleReason>, Option<u64>)> =
            if let Some(explicit_ids) = installation_ids {
                let mut deduped = Vec::with_capacity(explicit_ids.len());
                let mut seen = std::collections::HashSet::with_capacity(explicit_ids.len());
                for id in explicit_ids {
                    if id == local_installation_id {
                        return Ok(AccountMeshOutcome::of(
                            Err(AccountMeshRefusal::Forbidden),
                            None,
                        ));
                    }
                    if seen.insert(id.clone()) {
                        let row = row_map.get(id.as_str()).copied();
                        let display_name = labels
                            .get(&id)
                            .cloned()
                            .or_else(|| row.and_then(|r| r.display_name.clone()));
                        if protected_cloud_ids.contains(&id) {
                            excluded_cloud_count += 1;
                            refused_cloud_rows.push(RemoveStaleRowView {
                                installation_id: id,
                                display_name,
                                reason: None,
                                status: RemoveStaleRowStatus::RefusedCloud,
                                slot_revision: row.map(|r| r.slot_revision),
                            });
                            continue;
                        }
                        let reason = row.and_then(|r| {
                            stale::classify_stale_reason(
                                r,
                                &local_installation_id,
                                connected_live_ids.contains(&id),
                                now,
                            )
                        });
                        deduped.push((id, display_name, reason, row.map(|r| r.slot_revision)));
                    }
                }
                if seen.is_empty() {
                    return Ok(AccountMeshOutcome::of(
                        Err(AccountMeshRefusal::Invalid),
                        None,
                    ));
                }
                deduped
            } else {
                let selection = stale::select_stale_installations_with_cloud_exclusions(
                    &rows,
                    &local_installation_id,
                    &connected_live_ids,
                    &protected_cloud_ids,
                    now,
                    older_than_days,
                );
                excluded_cloud_count = selection.excluded_cloud_ids.len();
                selection
                    .candidates
                    .into_iter()
                    .map(|c| {
                        (
                            c.row.installation_id,
                            Some(c.label),
                            Some(c.reason),
                            Some(c.row.slot_revision),
                        )
                    })
                    .collect()
            };

        if dry_run || candidates.is_empty() {
            let skipped = refused_cloud_rows.len();
            let matched = candidates.len() + skipped;
            let mut preview_rows: Vec<RemoveStaleRowView> = candidates
                .into_iter()
                .map(
                    |(installation_id, display_name, reason, slot_revision)| RemoveStaleRowView {
                        installation_id,
                        display_name,
                        reason,
                        status: RemoveStaleRowStatus::WouldRemove,
                        slot_revision,
                    },
                )
                .collect();
            preview_rows.extend(refused_cloud_rows);
            return Ok(AccountMeshOutcome::of(
                Ok(RemoveStaleResultView {
                    dry_run,
                    matched,
                    removed: 0,
                    already_removed: 0,
                    skipped,
                    excluded_cloud_count,
                    rows: preview_rows,
                }),
                None,
            ));
        }

        let meta_by_id: std::collections::HashMap<String, (Option<String>, Option<StaleReason>)> =
            candidates
                .iter()
                .map(|(id, name, reason, _)| (id.clone(), (name.clone(), *reason)))
                .collect();
        let all_ids: Vec<String> = candidates.into_iter().map(|(id, ..)| id).collect();
        let matched = all_ids.len() + refused_cloud_rows.len();
        let mut out_rows = Vec::with_capacity(matched);
        let mut removed = 0usize;
        let mut already_removed = 0usize;
        let mut skipped = refused_cloud_rows.len();

        for chunk in all_ids.chunks(codeterm_account::account_mesh::wire::BATCH_REMOVE_MAX_ITEMS) {
            let batch = match service.mesh.remove_stale(chunk.to_vec()).await {
                Ok(batch) => batch,
                Err(failure) => return Ok(AccountMeshOutcome::of(Err(failure), None)),
            };
            removed += batch.removed_count as usize;
            already_removed += batch.already_removed_count as usize;
            skipped += batch.skipped_count as usize;
            for row in batch.results {
                if matches!(
                    row.status,
                    codeterm_account::account_mesh::wire::BatchRemoveRowStatus::Removed
                        | codeterm_account::account_mesh::wire::BatchRemoveRowStatus::AlreadyRemoved
                ) {
                    if let Some(mesh) = self.try_ext::<crate::MeshStateHandle>() {
                        mesh.lock()
                            .remove_account_installation(&row.installation_id);
                    }
                }
                let status =
                    RemoveStaleRowStatus::from_batch_row(row.status, row.reason.as_deref());
                if status == RemoveStaleRowStatus::RefusedCloud {
                    excluded_cloud_count += 1;
                }
                let (display_name, reason) = meta_by_id
                    .get(&row.installation_id)
                    .cloned()
                    .unwrap_or((None, None));
                out_rows.push(RemoveStaleRowView {
                    installation_id: row.installation_id,
                    display_name,
                    reason: if status == RemoveStaleRowStatus::RefusedCloud {
                        None
                    } else {
                        reason
                    },
                    status,
                    slot_revision: row.slot_revision,
                });
            }
        }
        out_rows.extend(refused_cloud_rows);

        Ok(AccountMeshOutcome::of(
            Ok(RemoveStaleResultView {
                dry_run: false,
                matched,
                removed,
                already_removed,
                skipped,
                excluded_cloud_count,
                rows: out_rows,
            }),
            None,
        ))
    }

    async fn account_mesh_session_revoke(
        &self,
        installation_id: Option<String>,
    ) -> Result<
        AccountMeshOutcome<codeterm_account::account_mesh::wire::SessionRevokedResult>,
        String,
    > {
        let self_id = self.installation_id().await?;
        let installation_id = installation_id.unwrap_or_else(|| self_id.as_str().to_owned());
        let own = installation_id == self_id.as_str();
        if own {
            let service = self.clone();
            let (_, result) = tokio::spawn(async move { service.account_sign_out_owned().await })
                .await
                .map_err(|_| codeterm_account::Error::Cancelled.to_string())??;
            let result = result.and_then(|result| result.ok_or(AccountMeshRefusal::Unavailable));
            return Ok(match result {
                Ok(result) => AccountMeshOutcome::of(Ok(result), None),
                Err(failure) => {
                    log::warn!("Account sign-out cleanup failed: stage=session_revoke error_kind={failure:?}");
                    AccountMeshOutcome::Refused {
                        ok: false,
                        request_id: None,
                        failure,
                        local_signed_out: true,
                    }
                }
            });
        }
        let service = self.account_mesh().await?;
        let _ = self.account().await?;
        let result = service.mesh.revoke_session(installation_id).await;
        Ok(AccountMeshOutcome::of(result, None))
    }

    async fn account_mesh_acknowledge_limit(&self, request_id: &str) -> Result<bool, String> {
        Ok(self
            .account_mesh()
            .await?
            .mesh
            .acknowledge_limit_notice(request_id)
            .await)
    }
}

async fn block_and_persist_sign_out(
    mesh: Option<crate::MeshStateHandle>,
    store: Arc<dyn AccountMeshStore>,
) -> Result<(), String> {
    if let Some(mesh) = mesh {
        let mut manager = mesh.lock();
        let account_epoch = manager.account_state().account_epoch.saturating_add(1);
        manager.apply_account_state(codeterm_mesh::account_mesh::AccountMeshState {
            account_epoch,
            presence: codeterm_mesh::account_mesh::AccountPresence::SignedOut,
            ..codeterm_mesh::account_mesh::AccountMeshState::default()
        });
    }
    let mut record = store.load().await.unwrap_or_default();
    record.signed_out = true;
    store
        .save(&record)
        .await
        .map_err(|_| "Account Mesh sign-out could not be persisted".to_string())
}

/// Wakes the gate only when the projection changes, so lifecycle pushes cannot storm announces.
fn publish_mesh_state(
    sender: &watch::Sender<codeterm_mesh::account_mesh::AccountMeshState>,
    next: codeterm_mesh::account_mesh::AccountMeshState,
) -> bool {
    sender.send_if_modified(|current| {
        if *current == next {
            return false;
        }
        *current = next;
        true
    })
}

/// Gate state without a running account service: never open past a persisted or unreadable sign-out.
fn fallback_mesh_state(
    persisted: std::io::Result<AccountMeshRecord>,
) -> codeterm_mesh::account_mesh::AccountMeshState {
    use codeterm_mesh::account_mesh::{AccountMeshState, AccountPresence};
    match persisted {
        Ok(record) if !record.signed_out => AccountMeshState {
            registry_members: None,
            presence: AccountPresence::NeverSignedIn,
            revoked_installations: record.revoked_installations,
            ..AccountMeshState::default()
        },
        _ => AccountMeshState {
            registry_members: None,
            presence: AccountPresence::SignedOut,
            ..AccountMeshState::default()
        },
    }
}

async fn push_account_mesh_listener(service: Arc<ServiceContext>, mesh: crate::MeshStateHandle) {
    let mut changes = mesh.lock().gate_watch();
    let mut published: Option<Option<MeshEndpoint>> = None;
    loop {
        let endpoint = {
            let manager = mesh.lock();
            let identity = manager
                .network_transport
                .as_ref()
                .and_then(|status| status.identity.as_ref())
                .map(
                    |identity| codeterm_account::account_mesh::wire::NetworkIdentity {
                        kind: identity.kind.clone(),
                        network_id: identity.network_id.clone(),
                    },
                );
            manager
                .ready_tailnet_endpoint()
                .and_then(|(ip, port)| MeshEndpoint::new(ip, port))
                .map(|endpoint| endpoint.with_transport(identity))
        };
        if published.as_ref() != Some(&endpoint) {
            service.set_account_mesh_listener(endpoint.clone()).await;
            published = Some(endpoint);
        }
        if changes.changed().await.is_err() {
            return;
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpdatedResultView {
    pub display_name: String,
    pub metadata_revision: u64,
}
impl From<UpdatedResult> for UpdatedResultView {
    fn from(value: UpdatedResult) -> Self {
        Self {
            display_name: value.display_name,
            metadata_revision: value.metadata_revision,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RevokedResultView {
    pub installation_id: String,
    pub slot_revision: u64,
}
impl From<RevokedResult> for RevokedResultView {
    fn from(value: RevokedResult) -> Self {
        Self {
            installation_id: value.target_installation_id,
            slot_revision: value.slot_revision,
        }
    }
}
