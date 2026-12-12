//! Metadata-free peer invalidation for pending provider sign-in browser actions.
//!
//! When a target machine observes a verified OAuth URL or cancels/finishes/expires a
//! provider CLI login, it sends an empty `{}` POST to paired Full-access peers (bounded in
//! fanout and per-peer timeout) so their owner UIs can pull the latest verified action or
//! clear stale actions without polling and without putting any URL or secret on the wire.

use std::time::Duration;

use codeterm_service_core::mesh::types::AccessLevel;

use crate::routes::AppState;

const MAX_NOTIFY_PEERS: usize = 16;
const PER_PEER_NOTIFY_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn broadcast_provider_login_changed(state: &AppState) {
    let mut peer_ids: Vec<String> = {
        let mesh = state.mesh.lock();
        mesh.paired_peers
            .values()
            .filter(|peer| {
                peer.access_level == AccessLevel::Full && mesh.traffic_open(&peer.instance_id)
            })
            .map(|peer| peer.instance_id.clone())
            .collect()
    };
    peer_ids.sort();
    peer_ids.truncate(MAX_NOTIFY_PEERS);
    for peer_id in peer_ids {
        let _ = tokio::time::timeout(
            PER_PEER_NOTIFY_TIMEOUT,
            super::cloud_producer::send_owner_peer_post(
                state,
                &peer_id,
                "/api/secure-input/provider-login/notify-changed",
                serde_json::json!({}),
                "Peer provider-login invalidation skipped",
            ),
        )
        .await;
    }
}
