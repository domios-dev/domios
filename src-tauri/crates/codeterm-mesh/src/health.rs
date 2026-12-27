use std::future::Future;

use crate::transport::{PeerClient, SyncFailure};
use crate::types::{MeshSyncPayload, PeerAddress};
use crate::{MeshManager, MeshState};

pub(crate) struct PeerEndpoint {
    pub addresses: Vec<PeerAddress>,
    pub port: u16,
    pub token: String,
}

struct HealthProbe {
    endpoint: PeerEndpoint,
    payload: MeshSyncPayload,
    account_id: String,
    account_epoch: u64,
    link_nonce: Option<String>,
    online: bool,
    consecutive_misses: u8,
    now: u64,
}

impl HealthProbe {
    fn capture(manager: &mut MeshManager, peer_id: &str) -> Option<Self> {
        if !manager.traffic_open(peer_id)
            || !manager.peer_requests_allowed(peer_id)
            || manager.is_inbound_only_cloud_peer(peer_id)
        {
            return None;
        }
        let peer = manager.paired_peers.get(peer_id)?;
        let endpoint = PeerEndpoint {
            addresses: peer.addresses.clone(),
            port: peer.api_port,
            token: manager.sign_request_for(peer_id).ok()?,
        };
        let online = peer.online;
        let consecutive_misses = peer.consecutive_misses;
        let account_id = manager.account_state().signed_in_account()?.to_owned();
        let account_epoch = manager.account_state().account_epoch;
        let link_nonce = manager.link_record(peer_id)?.link_nonce.clone();
        Some(Self {
            endpoint,
            payload: manager.build_sync_payload(),
            account_id,
            account_epoch,
            link_nonce,
            online,
            consecutive_misses,
            now: manager.now(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerCheckOutcome {
    pub online: bool,
    pub state_changed: bool,
    pub identity_changed: bool,
}

pub async fn check_peer(mesh: &MeshState, peer_id: &str, last_sync: Option<u64>) -> Option<bool> {
    check_peer_detailed(mesh, peer_id, last_sync)
        .await
        .map(|outcome| outcome.online)
}

pub async fn check_peer_detailed(
    mesh: &MeshState,
    peer_id: &str,
    last_sync: Option<u64>,
) -> Option<PeerCheckOutcome> {
    check_peer_with_reprobe_outcome(
        mesh,
        peer_id,
        last_sync,
        ping,
        |client, payload| async move { client.send_sync(&payload).await },
    )
    .await
}

#[cfg(test)]
pub(crate) async fn check_peer_with_reprobe<C, P, PF, S, SF>(
    mesh: &MeshState,
    peer_id: &str,
    last_sync: Option<u64>,
    ping: P,
    sync: S,
) -> Option<bool>
where
    P: FnMut(PeerEndpoint) -> PF,
    PF: Future<Output = Result<C, ()>>,
    S: FnMut(C, MeshSyncPayload) -> SF,
    SF: Future<Output = Result<MeshSyncPayload, SyncFailure>>,
{
    check_peer_with_reprobe_outcome(mesh, peer_id, last_sync, ping, sync)
        .await
        .map(|outcome| outcome.online)
}

pub(crate) async fn check_peer_with_reprobe_outcome<C, P, PF, S, SF>(
    mesh: &MeshState,
    peer_id: &str,
    last_sync: Option<u64>,
    mut ping: P,
    mut sync: S,
) -> Option<PeerCheckOutcome>
where
    P: FnMut(PeerEndpoint) -> PF,
    PF: Future<Output = Result<C, ()>>,
    S: FnMut(C, MeshSyncPayload) -> SF,
    SF: Future<Output = Result<MeshSyncPayload, SyncFailure>>,
{
    let first = check_peer_with_outcome(mesh, peer_id, last_sync, &mut ping, &mut sync).await;
    if first.is_some() && mesh.lock().peer_needs_immediate_reprobe(peer_id) {
        return check_peer_with_outcome(mesh, peer_id, last_sync, &mut ping, &mut sync).await;
    }
    first
}

async fn ping(endpoint: PeerEndpoint) -> Result<PeerClient, ()> {
    ping_addresses_with(
        endpoint.addresses,
        endpoint.port,
        endpoint.token,
        |_address, client| async move {
            if client.probe_ping_reply().await.is_ok() {
                Some(client)
            } else {
                None
            }
        },
    )
    .await
}

pub(crate) async fn ping_addresses_with<F, Fut>(
    mut addresses: Vec<PeerAddress>,
    port: u16,
    token: String,
    probe: F,
) -> Result<PeerClient, ()>
where
    F: Fn(PeerAddress, PeerClient) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = Option<PeerClient>> + Send + 'static,
{
    if addresses.is_empty() {
        return Err(());
    }
    addresses.sort_by_key(crate::types::address_tier);
    let mut attempts = tokio::task::JoinSet::new();
    for address in addresses {
        let token = token.clone();
        let probe = probe.clone();
        attempts.spawn(async move {
            let client = PeerClient::new_signed(&address.ip, port, &token);
            probe(address, client).await
        });
    }
    while let Some(result) = attempts.join_next().await {
        if let Ok(Some(client)) = result {
            attempts.abort_all();
            return Ok(client);
        }
    }
    Err(())
}

#[cfg(test)]
pub(crate) async fn check_peer_with<C, P, PF, S, SF>(
    mesh: &MeshState,
    peer_id: &str,
    last_sync: Option<u64>,
    ping: P,
    sync: S,
) -> Option<bool>
where
    P: FnOnce(PeerEndpoint) -> PF,
    PF: Future<Output = Result<C, ()>>,
    S: FnOnce(C, MeshSyncPayload) -> SF,
    SF: Future<Output = Result<MeshSyncPayload, SyncFailure>>,
{
    check_peer_with_outcome(mesh, peer_id, last_sync, ping, sync)
        .await
        .map(|outcome| outcome.online)
}

pub(crate) async fn check_peer_with_outcome<C, P, PF, S, SF>(
    mesh: &MeshState,
    peer_id: &str,
    last_sync: Option<u64>,
    ping: P,
    sync: S,
) -> Option<PeerCheckOutcome>
where
    P: FnOnce(PeerEndpoint) -> PF,
    PF: Future<Output = Result<C, ()>>,
    S: FnOnce(C, MeshSyncPayload) -> SF,
    SF: Future<Output = Result<MeshSyncPayload, SyncFailure>>,
{
    let probe = HealthProbe::capture(&mut mesh.lock(), peer_id)?;
    let result = match ping(probe.endpoint).await {
        Ok(client) => {
            if probe.consecutive_misses == 0
                && !crate::types::should_proactive_sync(
                    true,
                    probe.online,
                    probe.now,
                    last_sync,
                    crate::discovery::PROACTIVE_SYNC_INTERVAL_SECS,
                )
            {
                return None;
            }
            sync(client, probe.payload).await
        }
        Err(()) => Err(SyncFailure::Request),
    };
    let (now_online, online_changed) = {
        let mut manager = mesh.lock();
        if manager.account_state().account_epoch != probe.account_epoch
            || manager.account_state().signed_in_account() != Some(probe.account_id.as_str())
            || manager
                .link_record(peer_id)
                .is_none_or(|record| record.link_nonce != probe.link_nonce)
            || !manager.traffic_open(peer_id)
        {
            return None;
        }
        let was_online = manager
            .paired_peers
            .get(peer_id)
            .is_some_and(|peer| manager.effective_peer_online(peer));
        let status = match &result {
            Ok(_) => 200,
            Err(SyncFailure::Refused(status)) => *status,
            Err(_) => 0,
        };
        manager.record_peer_http_status(peer_id, probe.link_nonce.as_deref(), status);
        let now_online = manager
            .paired_peers
            .get(peer_id)
            .is_some_and(|peer| manager.effective_peer_online(peer));
        (now_online, was_online != now_online)
    };
    let (identity_changed, endpoints_changed) = if let Ok(payload) = result {
        let identity_changed = mesh
            .lock()
            .apply_machine_identity_sync(peer_id, &payload.peers);
        let endpoints_changed =
            !crate::endpoint_gossip::receive_endpoint_records(mesh, payload.endpoints)
                .await
                .is_empty();
        (identity_changed, endpoints_changed)
    } else {
        (false, false)
    };
    Some(PeerCheckOutcome {
        online: now_online,
        state_changed: online_changed || endpoints_changed,
        identity_changed,
    })
}
