use super::*;
use crate::health::{
    check_peer_with, check_peer_with_outcome, check_peer_with_reprobe,
    check_peer_with_reprobe_outcome, ping_addresses_with,
};
use crate::manager::{ConnectionPhase, PEER_OFFLINE_MISS_THRESHOLD};
use crate::transport::{SyncFailure, PROBE_PING_TIMEOUT};
use crate::types::{MeshSyncPayload, PeerAddress};
use std::sync::atomic::AtomicUsize;

fn payload() -> MeshSyncPayload {
    MeshSyncPayload {
        endpoints: Vec::new(),
        peers: Vec::new(),
        generation: 0,
    }
}

async fn connected() -> (Machine, Machine) {
    let clock = clock();
    let (a, b) = (machine(1, &clock), machine(2, &clock));
    enroll_all(&[&a, &b]);
    a.sign_in(1, ACCOUNT, START + MEMBERSHIP_TTL);
    b.sign_in(1, ACCOUNT, START + MEMBERSHIP_TTL);
    link_installation_with(&a.mesh, &Loopback::new(&[&a, &b]), &b.installation_id)
        .await
        .unwrap();
    (a, b)
}

#[tokio::test]
async fn health_public_ping_waits_for_authenticated_sync_before_restoring_online() {
    let (a, b) = connected().await;
    a.mesh.lock().paired_peers.get_mut(&b.id()).unwrap().online = false;
    let ping_mesh = a.mesh.clone();
    let sync_mesh = a.mesh.clone();
    let result = check_peer_with(
        &a.mesh,
        &b.id(),
        Some(START),
        move |_| async move {
            assert!(!ping_mesh.lock().account_mesh_pairs()[0].online);
            Ok(())
        },
        move |(), _| async move {
            assert!(!sync_mesh.lock().account_mesh_pairs()[0].online);
            Ok(payload())
        },
    )
    .await;
    assert_eq!(result, Some(true));
    assert!(a.mesh.lock().account_mesh_pairs()[0].online);
    assert_eq!(
        a.mesh.lock().connection_phases()[0].phase,
        ConnectionPhase::Ready
    );
}

#[tokio::test]
async fn health_auth_and_version_refusals_clear_usable_state_immediately() {
    for failure in [
        SyncFailure::Refused(401),
        SyncFailure::Refused(403),
        SyncFailure::Refused(426),
    ] {
        let (a, b) = connected().await;
        let result = check_peer_with(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Ok(()) },
            move |(), _| async move { Err(failure) },
        )
        .await;
        assert_eq!(result, Some(false));
        assert!(!a.mesh.lock().paired_peers[&b.id()].online);
        assert!(!a.mesh.lock().account_mesh_pairs()[0].online);
        assert_ne!(
            a.mesh.lock().connection_phases()[0].phase,
            ConnectionPhase::Ready
        );
    }
}

#[tokio::test]
async fn health_transient_failures_require_two_consecutive_misses_without_relink() {
    for failure in [
        SyncFailure::Request,
        SyncFailure::InvalidReply,
        SyncFailure::Refused(500),
    ] {
        let (a, b) = connected().await;
        let gate = a.mesh.lock().gate_watch();
        let first = check_peer_with_outcome(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Ok(()) },
            move |(), _| async move { Err(failure) },
        )
        .await
        .unwrap();
        assert!(
            first.online,
            "single miss returns post-count online state (true), not raw failure"
        );
        assert!(!first.state_changed);
        {
            let manager = a.mesh.lock();
            assert!(manager.paired_peers[&b.id()].online);
            assert_eq!(manager.paired_peers[&b.id()].consecutive_misses, 1);
            assert!(manager.account_mesh_pairs()[0].online);
            assert!(manager.has_healthy_connection(&b.installation_id));
            assert_eq!(manager.connection_phases()[0].phase, ConnectionPhase::Ready);
        }
        assert!(
            !gate.has_changed().unwrap(),
            "single miss must not bump gate or trigger re-link"
        );

        let second = check_peer_with_outcome(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Ok(()) },
            move |(), _| async move { Err(failure) },
        )
        .await
        .unwrap();
        assert!(!second.online);
        assert!(second.state_changed);
        {
            let manager = a.mesh.lock();
            assert!(!manager.paired_peers[&b.id()].online);
            assert_eq!(
                manager.paired_peers[&b.id()].consecutive_misses,
                PEER_OFFLINE_MISS_THRESHOLD
            );
            assert!(!manager.account_mesh_pairs()[0].online);
            assert!(!manager.has_healthy_connection(&b.installation_id));
            assert_eq!(
                manager.connection_phases()[0].phase,
                ConnectionPhase::Failed
            );
        }
        assert!(gate.has_changed().unwrap());
    }
}

#[tokio::test]
async fn health_miss_success_miss_resets_only_on_outbound_proof_and_one_way_break_goes_offline() {
    let (a, b) = connected().await;
    // Miss 1 -> stays online with consecutive_misses = 1.
    assert_eq!(
        check_peer_with(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Err::<(), _>(()) },
            |(), _| async { panic!("unreachable ping cannot sync") },
        )
        .await,
        Some(true)
    );
    assert!(a.mesh.lock().paired_peers[&b.id()].online);
    assert_eq!(a.mesh.lock().paired_peers[&b.id()].consecutive_misses, 1);

    // One-way break: inbound announce from B does NOT reset misses; it queues an outbound probe.
    let ann = {
        let mut b_mesh = b.mesh.lock();
        b_mesh.tailscale_ip = Some(b.ip.clone());
        let mut ann = b_mesh.build_announce();
        ann.online = true;
        ann
    };
    assert!(ann.online);
    let change = a.mesh.lock().apply_announce(&b.id(), &ann).unwrap();
    assert!(!change.online_changed);
    assert_eq!(a.mesh.lock().paired_peers[&b.id()].consecutive_misses, 1);
    assert_eq!(a.mesh.lock().take_pending_probe_peers(), vec![b.id()]);

    // Outbound miss 2 right after inbound announce marks B offline.
    assert_eq!(
        check_peer_with(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Err::<(), _>(()) },
            |(), _| async { panic!("unreachable ping cannot sync") },
        )
        .await,
        Some(false)
    );
    assert!(!a.mesh.lock().paired_peers[&b.id()].online);

    // Inbound online announce while B is offline keeps B offline until our own probe succeeds.
    let change = a.mesh.lock().apply_announce(&b.id(), &ann).unwrap();
    assert!(!change.online_changed);
    assert!(!a.mesh.lock().paired_peers[&b.id()].online);
    assert_eq!(a.mesh.lock().take_pending_probe_peers(), vec![b.id()]);

    // Outbound probe success restores online and resets consecutive_misses.
    assert_eq!(
        check_peer_with(
            &a.mesh,
            &b.id(),
            Some(START),
            |_| async { Ok(()) },
            |(), _| async { Ok(payload()) },
        )
        .await,
        Some(true)
    );
    assert!(a.mesh.lock().paired_peers[&b.id()].online);
    assert_eq!(a.mesh.lock().paired_peers[&b.id()].consecutive_misses, 0);

    // Miss -> outbound announce ack -> miss stays online.
    assert_eq!(
        check_peer_with(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Err::<(), _>(()) },
            |(), _| async { panic!("unreachable ping cannot sync") },
        )
        .await,
        Some(true)
    );
    a.mesh.lock().record_announce_outcome(&b.id(), true);
    assert_eq!(a.mesh.lock().paired_peers[&b.id()].consecutive_misses, 0);
    assert_eq!(
        check_peer_with(
            &a.mesh,
            &b.id(),
            None,
            |_| async { Err::<(), _>(()) },
            |(), _| async { panic!("unreachable ping cannot sync") },
        )
        .await,
        Some(true)
    );
    assert!(a.mesh.lock().paired_peers[&b.id()].online);
    assert_eq!(a.mesh.lock().paired_peers[&b.id()].consecutive_misses, 1);
}

#[tokio::test]
async fn health_parallel_ping_succeeds_without_waiting_for_stalled_address() {
    assert_eq!(PROBE_PING_TIMEOUT, std::time::Duration::from_secs(5));
    let addresses = vec![
        PeerAddress {
            ip: "100.64.0.10".into(),
            is_tailscale: true,
        },
        PeerAddress {
            ip: "192.168.1.10".into(),
            is_tailscale: false,
        },
    ];
    let started = Arc::new(AtomicUsize::new(0));
    let started_probe = started.clone();
    let result = ping_addresses_with(addresses, 7685, "tok".into(), move |addr, client| {
        let started = started_probe.clone();
        async move {
            started.fetch_add(1, Ordering::SeqCst);
            if addr.ip == "100.64.0.10" {
                std::future::pending::<Option<crate::transport::PeerClient>>().await
            } else {
                Some(client)
            }
        }
    })
    .await;
    assert!(result.is_ok());
    assert!(started.load(Ordering::SeqCst) >= 1);
}

#[tokio::test]
async fn health_reprobe_recovers_single_loss_and_marks_real_loss_offline_in_two_attempts() {
    // Single transient loss -> immediate re-probe succeeds -> stays online, 2 attempts total.
    let (a, b) = connected().await;
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_ping = attempts.clone();
    let recovered = check_peer_with_reprobe(
        &a.mesh,
        &b.id(),
        Some(START),
        move |_| {
            let n = attempts_ping.fetch_add(1, Ordering::SeqCst);
            async move {
                if n == 0 {
                    Err(())
                } else {
                    Ok(())
                }
            }
        },
        |(), _| async { Ok(payload()) },
    )
    .await;
    assert_eq!(recovered, Some(true));
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert!(a.mesh.lock().account_mesh_pairs()[0].online);
    assert_eq!(a.mesh.lock().paired_peers[&b.id()].consecutive_misses, 0);

    // Real loss -> immediate re-probe also fails -> offline in 2 attempts without syncing.
    let fail_attempts = Arc::new(AtomicUsize::new(0));
    let fail_ping = fail_attempts.clone();
    let lost = check_peer_with_reprobe(
        &a.mesh,
        &b.id(),
        Some(START),
        move |_| {
            fail_ping.fetch_add(1, Ordering::SeqCst);
            async { Err::<(), _>(()) }
        },
        |(), _| async { panic!("An unreachable peer cannot be synced") },
    )
    .await;
    assert_eq!(lost, Some(false));
    assert_eq!(fail_attempts.load(Ordering::SeqCst), 2);
    assert!(!a.mesh.lock().account_mesh_pairs()[0].online);

    // 401 refusal -> immediate offline in 1 attempt, no re-probe.
    let (c, d) = connected().await;
    let auth_attempts = Arc::new(AtomicUsize::new(0));
    let auth_ping = auth_attempts.clone();
    let refused = check_peer_with_reprobe(
        &c.mesh,
        &d.id(),
        None,
        move |_| {
            auth_ping.fetch_add(1, Ordering::SeqCst);
            async { Ok(()) }
        },
        |(), _| async { Err(SyncFailure::Refused(401)) },
    )
    .await;
    assert_eq!(refused, Some(false));
    assert_eq!(auth_attempts.load(Ordering::SeqCst), 1);
    assert!(!c.mesh.lock().account_mesh_pairs()[0].online);
    assert_eq!(
        c.mesh.lock().connection_phases()[0].phase,
        ConnectionPhase::AuthRefused
    );
}

#[tokio::test]
async fn health_steady_sync_reports_no_change_and_no_gate_bump() {
    let (a, b) = connected().await;
    let gate = a.mesh.lock().gate_watch();
    let outcome = check_peer_with_reprobe_outcome(
        &a.mesh,
        &b.id(),
        None,
        |_| async { Ok(()) },
        |(), _| async { Ok(payload()) },
    )
    .await
    .unwrap();
    assert!(outcome.online);
    assert!(!outcome.state_changed);
    assert!(!outcome.identity_changed);
    assert!(!gate.has_changed().unwrap());

    // Single recovered miss also reports no state change and no gate bump.
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_ping = attempts.clone();
    let recovered = check_peer_with_reprobe_outcome(
        &a.mesh,
        &b.id(),
        None,
        move |_| {
            let n = attempts_ping.fetch_add(1, Ordering::SeqCst);
            async move {
                if n == 0 {
                    Err(())
                } else {
                    Ok(())
                }
            }
        },
        |(), _| async { Ok(payload()) },
    )
    .await
    .unwrap();
    assert!(recovered.online);
    assert!(!recovered.state_changed);
    assert!(!gate.has_changed().unwrap());

    // Real loss (two consecutive misses) reports state_changed = true.
    let lost = check_peer_with_reprobe_outcome(
        &a.mesh,
        &b.id(),
        None,
        |_| async { Err::<(), _>(()) },
        |(), _| async { panic!("unreachable peer cannot sync") },
    )
    .await
    .unwrap();
    assert!(!lost.online);
    assert!(lost.state_changed);
    assert!(gate.has_changed().unwrap());
}

#[tokio::test]
async fn health_relink_during_production_ping_discards_old_endpoint_results() {
    for (old_result, new_refused) in [
        (Err(SyncFailure::Refused(401)), false),
        (Err(SyncFailure::Refused(426)), false),
        (Err(SyncFailure::Request), false),
        (Ok(payload()), true),
    ] {
        let (a, b) = connected().await;
        let old_ip = b.ip.clone();
        let expected_ip = old_ip.clone();
        let old_nonce = a
            .mesh
            .lock()
            .link_record(&b.id())
            .unwrap()
            .link_nonce
            .clone();
        let transport = Loopback::new(&[&a, &b]);
        let peer_id = b.id();
        let target_id = peer_id.clone();
        let a_ref = &a;
        let b_ref = &b;
        let result = check_peer_with(
            &a.mesh,
            &peer_id,
            None,
            |endpoint| async move {
                assert_eq!(endpoint.addresses[0].ip, old_ip);
                assert_eq!(endpoint.port, b_ref.port);
                assert!(!endpoint.token.is_empty());
                link_installation_with(&a_ref.mesh, &transport, &b_ref.installation_id)
                    .await
                    .unwrap();
                let mut manager = a_ref.mesh.lock();
                let nonce = manager.link_record(&target_id).unwrap().link_nonce.clone();
                assert_ne!(nonce, old_nonce);
                manager.paired_peers.get_mut(&target_id).unwrap().addresses =
                    vec![PeerAddress::from_ip("192.0.2.99")];
                if new_refused {
                    manager.record_peer_http_status(&target_id, nonce.as_deref(), 401);
                }
                Ok(endpoint.addresses[0].ip.clone())
            },
            move |client_ip, _| async move {
                assert_eq!(client_ip, expected_ip);
                old_result
            },
        )
        .await;
        assert_eq!(result, None);
        assert_eq!(a.mesh.lock().account_mesh_pairs()[0].online, !new_refused);
        assert_eq!(
            a.mesh.lock().connection_phases()[0].phase,
            if new_refused {
                ConnectionPhase::AuthRefused
            } else {
                ConnectionPhase::Ready
            }
        );
    }
}

#[tokio::test]
async fn health_account_epoch_change_during_ping_discards_old_success_with_same_nonce() {
    let (a, b) = connected().await;
    let original_nonce = a
        .mesh
        .lock()
        .link_record(&b.id())
        .unwrap()
        .link_nonce
        .clone();
    let result = check_peer_with(
        &a.mesh,
        &b.id(),
        None,
        |_| async {
            let mut manager = a.mesh.lock();
            let mut state = manager.account_state().clone();
            state.account_epoch += 1;
            manager.apply_account_state(state);
            assert_eq!(
                manager.link_record(&b.id()).unwrap().link_nonce,
                original_nonce
            );
            manager.record_peer_http_status(&b.id(), original_nonce.as_deref(), 401);
            Ok(())
        },
        |(), _| async { Ok(payload()) },
    )
    .await;
    assert_eq!(result, None);
    assert!(!a.mesh.lock().account_mesh_pairs()[0].online);
    assert_eq!(
        a.mesh.lock().connection_phases()[0].phase,
        ConnectionPhase::AuthRefused
    );
}
