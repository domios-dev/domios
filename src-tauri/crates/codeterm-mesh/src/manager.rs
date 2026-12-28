mod account_admission;
mod account_gate;
mod cloud_liveness;
mod connection_lifecycle;
mod connection_observer;
mod machine_identity;
pub use cloud_liveness::{
    evaluate_inbound_cloud_liveness, InboundCloudEvidence, InboundCloudLiveness,
    CLOUD_RELAY_EVIDENCE_TTL_SECS,
};
pub use connection_lifecycle::{ConnectionPhase, PeerConnection, PEER_OFFLINE_MISS_THRESHOLD};
pub use machine_identity::set_machine_identity;
use std::collections::HashMap;
use std::sync::Arc;

use super::account_mesh::{self, ledger::LinkLedger};
use super::ports::{default_last_activity, LastActivityProvider};
use super::types::{self, MeshPeersResponse, MeshStatus, PairedPeer};
use super::{crown, identity, peers, transport};

mod announce;
pub use account_admission::{AdmissionContext, LinkConfirmation, PendingLink};
pub use account_gate::{blocked_message, wait_until_blocked};
pub use announce::PeerAnnounceChange;

/// Central mesh state — composes identity with peer/discovery state.
/// Single Mutex — no lock ordering concerns.
pub struct MeshManager {
    pub(crate) inbound_only: bool,
    pub(crate) reverse_streams: HashMap<String, [u8; 32]>,
    pub(crate) cloud_relay_ok_at: HashMap<String, u64>,
    pub ident: identity::IdentityManager,
    machine_identity: crate::machine_identity::Revision,
    peer_machine_identities: HashMap<String, crate::machine_identity::Revision>,
    machine_identity_writer: Arc<parking_lot::Mutex<()>>,
    pub paired_peers: HashMap<String, PairedPeer>,
    pub account_installations: Vec<types::AccountInstallation>,
    pub registry_names: Vec<types::RegistryMachineName>,
    pub(crate) announce_slots: Arc<tokio::sync::Semaphore>,
    pub(crate) address_refresh: crate::broadcast::refresh::RefreshState,
    pub(crate) address_announcements: Arc<crate::broadcast::coalesce::AddressAnnouncements>,
    pub tailscale_ip: Option<String>,
    pub network_transport: Option<crate::network_transport::TransportStatus>,
    pub local_ip: Option<String>,
    pub local_web_ui: Option<types::WebUiAnnouncement>,
    pub api_port: u16,
    pub build_hash: String,
    pub local_http_healthy: bool,
    pub ready_listeners: Vec<std::net::SocketAddr>,
    pub disk_persist: bool,
    pub seen_nonces: HashMap<String, u64>,
    local_gossip_generation: u64,
    /// Paired peers whose latest announce was never acknowledged; flushed when they reconnect.
    unacked_announce: std::collections::HashSet<String>,
    last_gossip_claim_ids: Vec<String>,
    pub protocol_refusals: crate::protocol_refusals::ProtocolRefusals,
    pub last_activity: Arc<dyn LastActivityProvider>,
    connection_observer: Option<connection_observer::ConnectionObserver>,
    connection_phases: HashMap<String, ConnectionPhase>,
    peer_request_retry: HashMap<String, u64>,
    connection_phase_observer: Option<Arc<dyn Fn(PeerConnection) + Send + Sync>>,
    links: LinkLedger,
    account: account_mesh::AccountMeshState,
    account_authority: Option<Arc<dyn account_mesh::AccountMeshAuthority>>,
    pub(crate) endpoint_records: crate::endpoint_gossip::EndpointRecords,
    pub signed_registry: Option<codeterm_entitlements::DetachedGrant>,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    gate_generation: tokio::sync::watch::Sender<u64>,
    transport_generation: tokio::sync::watch::Sender<u64>,
    pending_links: HashMap<String, account_admission::PendingLink>,
    account_ready: bool,
    remote_access_epoch: u64,
    mesh_enable_generation: u64,
    peer_grant_epochs: HashMap<String, u64>,
    pending_probe_peers: std::collections::HashSet<String>,
    probe_notify: Arc<tokio::sync::Notify>,
}

impl MeshManager {
    pub fn request_peer_probe(&mut self, peer_id: &str) {
        if self.paired_peers.contains_key(peer_id) {
            self.pending_probe_peers.insert(peer_id.to_owned());
            self.probe_notify.notify_one();
        }
    }

    pub fn probe_notifier(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.probe_notify)
    }

    pub fn take_pending_probe_peers(&mut self) -> Vec<String> {
        self.pending_probe_peers.drain().collect()
    }
    pub fn mesh_enable_generation(&self) -> u64 {
        self.mesh_enable_generation
    }

    pub fn note_mesh_enabled(&mut self) -> u64 {
        self.peer_request_retry.clear();
        self.mesh_enable_generation = self.mesh_enable_generation.wrapping_add(1);
        self.mesh_enable_generation
    }

    pub fn record_announce_outcome(&mut self, peer_id: &str, acknowledged: bool) {
        if acknowledged {
            self.unacked_announce.remove(peer_id);
            self.record_outbound_liveness(peer_id);
        } else {
            self.unacked_announce.insert(peer_id.to_string());
        }
    }

    pub fn has_unacked_announce(&self, peer_id: &str) -> bool {
        self.unacked_announce.contains(peer_id)
    }

    pub fn new(instance_name: String, api_port: u16) -> Self {
        let identity = peers::load_or_create_identity();
        let removed = if cfg!(any(test, feature = "test-support")) {
            peers::LegacyPairRemoval::default()
        } else {
            peers::remove_legacy_pair_store()
        };
        for path in removed.removed {
            log::info!("[mesh] Removed legacy pair store {}", path.display());
        }
        for (path, error) in removed.failed {
            log::warn!(
                "[mesh] Could not remove legacy pair store {}: {}",
                path.display(),
                error
            );
        }
        let mut manager = Self::in_memory(identity, instance_name, api_port);
        manager.load_machine_identity();
        manager.disk_persist = true;
        manager
    }

    pub fn in_memory(identity: types::MeshIdentity, instance_name: String, api_port: u16) -> Self {
        let ident = identity::IdentityManager::new(identity, instance_name);
        let machine_identity = crate::machine_identity::Revision {
            identity: crate::machine_identity::MachineIdentity::inferred(
                std::env::consts::OS,
                std::env::var_os("DISPLAY").is_none()
                    && std::env::var_os("WAYLAND_DISPLAY").is_none(),
            ),
            number: 0,
        };
        Self {
            ident,
            machine_identity,
            peer_machine_identities: HashMap::new(),
            machine_identity_writer: Default::default(),
            paired_peers: HashMap::new(),
            account_installations: Vec::new(),
            registry_names: Vec::new(),
            announce_slots: Arc::new(tokio::sync::Semaphore::new(8)),
            address_refresh: Default::default(),
            address_announcements: Default::default(),
            tailscale_ip: None,
            network_transport: None,
            local_ip: None,
            local_web_ui: None,
            api_port,
            build_hash: String::new(),
            local_http_healthy: true,
            ready_listeners: Vec::new(),
            disk_persist: false,
            seen_nonces: HashMap::new(),
            local_gossip_generation: 0,
            unacked_announce: std::collections::HashSet::new(),
            last_gossip_claim_ids: Vec::new(),
            protocol_refusals: Default::default(),
            last_activity: default_last_activity(),
            connection_observer: None,
            connection_phases: HashMap::new(),
            peer_request_retry: HashMap::new(),
            connection_phase_observer: None,
            links: LinkLedger::default(),
            account: account_mesh::AccountMeshState::default(),
            account_authority: None,
            signed_registry: None,
            inbound_only: false,
            reverse_streams: HashMap::new(),
            cloud_relay_ok_at: HashMap::new(),
            endpoint_records: Default::default(),
            clock: Arc::new(account_gate::system_now),
            gate_generation: tokio::sync::watch::channel(0).0,
            transport_generation: tokio::sync::watch::channel(0).0,
            pending_links: HashMap::new(),
            account_ready: true,
            remote_access_epoch: 0,
            mesh_enable_generation: 0,
            peer_grant_epochs: HashMap::new(),
            pending_probe_peers: std::collections::HashSet::new(),
            probe_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub fn with_last_activity(
        instance_name: String,
        api_port: u16,
        last_activity: Arc<dyn LastActivityProvider>,
    ) -> Self {
        let mut mgr = Self::new(instance_name, api_port);
        mgr.last_activity = last_activity;
        mgr
    }

    // ── Forwarding methods (minimize caller changes) ────────────────

    pub fn machine_count(&self) -> usize {
        self.paired_peers.len().saturating_add(1)
    }

    pub fn bind_connection_observer(&mut self, observer: Arc<dyn Fn(usize) + Send + Sync>) {
        self.bind_connection_observers(observer, Arc::new(|_| {}));
    }

    pub fn bind_connection_observers(
        &mut self,
        observer: Arc<dyn Fn(usize) + Send + Sync>,
        counts: Arc<dyn Fn(usize) + Send + Sync>,
    ) {
        counts(self.machine_count());
        self.connection_observer = Some(connection_observer::ConnectionObserver::new(
            self.paired_peers.keys().cloned().collect(),
            observer,
            counts,
        ));
    }

    pub fn save(&self) -> Result<(), String> {
        self.save_with(|| Ok(()))
    }

    pub fn save_with(&self, persist: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        persist()?;
        if let Some(observer) = &self.connection_observer {
            observer.committed(self.paired_peers.keys().cloned().collect());
        }
        Ok(())
    }

    pub fn check_and_record_nonce(&mut self, token: &str) -> Result<(), String> {
        self.check_and_record_nonce_id(crown::nonce_from_token(token)?)
    }

    pub fn check_and_record_nonce_id(&mut self, nonce: String) -> Result<(), String> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if self.seen_nonces.contains_key(&nonce) {
            return Err(format!("Replay detected: nonce {} already used", nonce));
        }
        self.seen_nonces.insert(nonce, now);
        self.seen_nonces
            .retain(|_, &mut ts| now.saturating_sub(ts) <= 310);
        Ok(())
    }

    pub fn signing_credentials(&self) -> Option<(String, String)> {
        Some((
            self.ident.identity.instance_id.clone(),
            self.ident.identity.private_key.clone()?,
        ))
    }

    pub fn sign_request(&self) -> Result<String, String> {
        self.ident.sign_request()
    }
    /// Keys of paired peers whose edge is open now; every inbound peer check reads this.
    pub fn known_public_keys(&self) -> HashMap<String, String> {
        self.paired_peers
            .iter()
            .filter(|(id, _)| self.traffic_open(id))
            .map(|(id, peer)| (id.clone(), peer.public_key.clone()))
            .collect()
    }
    pub fn authenticate_request(&self, signed_token: &str) -> Option<String> {
        crown::verify_signed_request(signed_token, &self.known_public_keys()).ok()
    }

    // ── Status & peers ──────────────────────────────────────────────

    pub fn status(&self) -> MeshStatus {
        MeshStatus {
            enabled: true,
            instance_id: self.ident.identity.instance_id.clone(),
            instance_name: self.ident.instance_name.clone(),
            build: self.build_hash.clone(),
            tailscale_ip: self.tailscale_ip.clone(),
            local_ip: self.local_ip.clone(),
            api_port: self.api_port,
            paired_count: self.paired_peers.len(),
            transport: self.network_transport.clone(),
            web_ui: self.local_web_ui.clone(),
        }
    }

    pub fn peers_response(&self) -> MeshPeersResponse {
        let paired: Vec<PairedPeer> = self
            .paired_peers
            .values()
            .filter(|peer| {
                self.account.signed_in_account().is_some()
                    && self
                        .links
                        .get(&peer.instance_id)
                        .and_then(|record| record.installation_id())
                        .is_some_and(|id| {
                            self.account_installations
                                .iter()
                                .any(|row| row.installation_id == id && row.active)
                        })
            })
            .map(|peer| {
                let mut peer = peer.clone();
                peer.online = self.effective_peer_online(&peer);
                peer
            })
            .collect();
        let mut installations: std::collections::BTreeMap<_, _> = self
            .account_installations
            .iter()
            .filter(|row| row.active)
            .cloned()
            .map(|row| (row.installation_id.clone(), row))
            .collect();
        for connection in self.account_mesh_pairs() {
            if let Some(row) = connection
                .installation_id
                .as_ref()
                .and_then(|id| installations.get_mut(id))
            {
                row.instance_id = Some(connection.instance_id);
                row.online = connection.online && row.active && !row.signed_out;
                if row.active && !row.signed_out {
                    if let Some(expiry) = self.peer_membership_expiry(&row.installation_id) {
                        row.membership_expires_at =
                            Some(row.membership_expires_at.unwrap_or(0).max(expiry));
                    }
                }
            }
        }
        MeshPeersResponse {
            direct_ingress: self
                .endpoint_records()
                .into_iter()
                .filter_map(|r| {
                    let id = r.claim.installation_id;
                    let endpoint = r.claim.endpoint?.cloud_endpoint()?;
                    let stream_attached = self.reverse_streams.contains_key(&id);
                    Some((
                        id,
                        types::DirectIngressStatus {
                            address: endpoint.to_string(),
                            stream_attached,
                            inbound_only: true,
                        },
                    ))
                })
                .collect(),
            local_machine_identity: self.machine_identity(),
            machine_identities: paired
                .iter()
                .filter_map(|peer| {
                    self.peer_machine_identity(&peer.instance_id)
                        .map(|identity| (peer.instance_id.clone(), identity))
                })
                .collect(),
            installations: installations.into_values().collect(),
            paired,
            local_instance_name: self.ident.instance_name.clone(),
            local_last_active_ms: self.last_activity.read_for_gossip(),
            local_dev: codeterm_paths::is_dev_instance(),
        }
    }

    pub fn resolve_peer(
        &self,
        target: &str,
    ) -> Result<&PairedPeer, crate::paired_resolve::ResolvePairedError> {
        crate::paired_resolve::resolve_paired_peer_with_registry_names(
            &self.paired_peers,
            &self.account_installations,
            &self.registry_names,
            |instance_id| {
                self.links
                    .get(instance_id)
                    .and_then(|r| r.installation_id())
            },
            target,
        )
    }

    /// Resolves a peer like [`Self::resolve_peer`], also accepting a unique
    /// offline match for local peer-maintenance operations (`set-addr`, `announce --to`).
    pub fn resolve_peer_including_offline(
        &self,
        target: &str,
    ) -> Result<&PairedPeer, crate::paired_resolve::ResolvePairedError> {
        match self.resolve_peer(target) {
            Ok(peer) => Ok(peer),
            Err(crate::paired_resolve::ResolvePairedError::NoOnlineCandidate {
                candidates,
                ..
            }) if candidates.len() == 1 => self
                .paired_peers
                .get(&candidates[0].instance_id)
                .ok_or(crate::paired_resolve::ResolvePairedError::NotFound),
            Err(error) => Err(error),
        }
    }

    pub fn account_peer_revoked(&self, instance_id: &str) -> bool {
        self.links
            .get(instance_id)
            .and_then(|record| record.installation_id())
            .is_some_and(|installation| self.account.revoked_installations.contains(installation))
    }

    // ── Peer management ─────────────────────────────────────────────

    pub fn remove_account_peer(&mut self, instance_id: &str) {
        self.paired_peers.remove(instance_id);
        self.peer_machine_identities.remove(instance_id);
        self.peer_request_retry.remove(instance_id);
        self.links.remove(instance_id);
        self.peer_grant_epochs.remove(instance_id);
        self.protocol_refusals.forget(instance_id);
        self.bump_gate();
    }

    pub fn remove_account_installation(&mut self, installation_id: &str) {
        self.cloud_relay_ok_at.remove(installation_id);
        let matching: Vec<String> = self
            .links
            .links
            .iter()
            .filter(|(_, record)| record.installation_id() == Some(installation_id))
            .map(|(instance_id, _)| instance_id.clone())
            .collect();
        for instance_id in matching {
            self.remove_account_peer(&instance_id);
        }
    }

    // ── Sync & transport ────────────────────────────────────────────

    pub fn apply_gossip_peer_info(&mut self, info: &types::GossipPeerInfo) {
        if let Some(p) = self.paired_peers.get_mut(&info.instance_id) {
            p.last_active_ms = if info.dev { None } else { info.last_active_ms };
        }
    }

    pub fn build_sync_payload(&mut self) -> types::MeshSyncPayload {
        let is_dev = codeterm_paths::is_dev_instance();
        let self_last = self.last_activity.read_for_gossip();
        let mut peers: Vec<types::GossipPeerInfo> = self
            .paired_peers
            .values()
            .map(|p| types::GossipPeerInfo {
                machine_identity: None,
                instance_id: p.instance_id.clone(),
                instance_name: p.instance_name.clone(),
                addresses: p.addresses.clone(),
                api_port: p.api_port,
                dev: false,
                last_active_ms: p.last_active_ms,
            })
            .collect();
        peers.push(types::GossipPeerInfo {
            machine_identity: self.sign_machine_identity(),
            instance_id: self.ident.identity.instance_id.clone(),
            instance_name: self.ident.instance_name.clone(),
            addresses: self.local_announce_addresses(),
            api_port: self.api_port,
            dev: is_dev,
            last_active_ms: self_last,
        });
        let mut claim_ids: Vec<String> =
            peers.iter().map(|peer| peer.instance_id.clone()).collect();
        claim_ids.sort();
        if claim_ids != self.last_gossip_claim_ids {
            self.local_gossip_generation = self.local_gossip_generation.saturating_add(1);
            self.last_gossip_claim_ids = claim_ids;
        }
        types::MeshSyncPayload {
            peers,
            generation: self.local_gossip_generation,
            endpoints: self.endpoint_records(),
        }
    }

    pub fn broadcast_clients(&self) -> Vec<transport::PeerClient> {
        self.paired_peers
            .keys()
            .filter_map(|pid| self.client_for(pid))
            .collect()
    }

    pub fn broadcast_clients_except(&self, exclude_id: &str) -> Vec<transport::PeerClient> {
        self.paired_peers
            .keys()
            .filter(|pid| pid.as_str() != exclude_id)
            .filter_map(|pid| self.client_for(pid))
            .collect()
    }

    pub fn peer_route_endpoints(&self, peer_id: &str) -> Option<(String, Vec<String>)> {
        if !self.traffic_open(peer_id) {
            return None;
        }
        let peer = self.paired_peers.get(peer_id)?;
        if let Some(record) = self
            .link_record(peer_id)
            .and_then(|link| link.installation_id())
            .and_then(|installation| self.verified_endpoint_record(installation))
        {
            let (ip, port) = record.claim.endpoint.as_ref()?.tailnet()?;
            return Some((transport::peer_http_origin(ip, port), Vec::new()));
        }
        let mut addresses = types::sanitize_addresses(&peer.addresses);
        addresses.sort_by_key(types::address_tier);
        let mut endpoints = addresses
            .iter()
            .map(|address| transport::peer_http_origin(&address.ip, peer.api_port));
        let primary = endpoints.next()?;
        let mut alternatives = Vec::new();
        for endpoint in endpoints {
            if endpoint != primary && !alternatives.contains(&endpoint) {
                alternatives.push(endpoint);
            }
        }
        Some((primary, alternatives))
    }

    pub fn client_for(&self, peer_id: &str) -> Option<transport::PeerClient> {
        let (primary, alternatives) = self.peer_route_endpoints(peer_id)?;
        let token = self.sign_request().ok()?;
        Some(transport::PeerClient::new_signed_route(
            primary,
            alternatives,
            &token,
        ))
    }
}

#[cfg(test)]
mod persistence_tests;

#[cfg(test)]
mod liveness_tests;

#[cfg(test)]
mod tests;
