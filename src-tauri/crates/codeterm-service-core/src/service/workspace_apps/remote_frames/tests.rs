use super::*;

fn owner(token_fp: &str, client_id: Option<&str>, epoch: Option<u64>) -> RemoteFrameOwner {
    RemoteFrameOwner {
        token_fp: token_fp.into(),
        client_id: client_id.map(str::to_owned),
        remote_access_epoch: epoch,
    }
}

#[test]
fn ticket_stops_serving_after_active_ttl_wakes_during_dormant_and_dies_after_24h() {
    let store = RemoteFrameTickets::default();
    let t0 = Instant::now();
    let target = RemoteFrameTarget::Local {
        app_id: "app_a".into(),
    };
    let caller = owner("fp-1", Some("phone-1"), Some(7));

    let issued = store
        .issue_at(
            target.clone(),
            caller.clone(),
            Some("https://pc.tailnet.ts.net".into()),
            t0,
            1_000,
        )
        .unwrap();
    assert!(is_valid_ticket(&issued.ticket));
    assert_eq!(issued.nonce.len(), 32);
    assert_eq!(issued.ttl_ms, ACTIVE_TICKET_TTL.as_millis() as u64);
    assert_eq!(issued.expires_at_ms, 1_000 + issued.ttl_ms);

    // Debug output must never leak the raw ticket or nonce.
    let dbg = format!("{issued:?}");
    assert!(!dbg.contains(&issued.ticket));
    assert!(!dbg.contains(&issued.nonce));

    // Active before 10 min.
    let active = store
        .validate_active_at(&issued.ticket, Some(7), t0 + Duration::from_secs(599))
        .expect("ticket active before TTL");
    assert_eq!(active.target, target);
    assert_eq!(active.nonce, issued.nonce);
    assert!(!format!("{active:?}").contains(&issued.nonce));

    // At 10 min it stops serving (dormant), NOT immediately deleted.
    assert!(store
        .validate_active_at(&issued.ticket, Some(7), t0 + ACTIVE_TICKET_TTL)
        .is_none());

    // Same caller wakes the dormant ticket 3 hours later -> exact same ticket + nonce.
    let t_wake = t0 + ACTIVE_TICKET_TTL + Duration::from_secs(3 * 3600);
    let woken = store
        .renew_at(&issued.ticket, &target, &caller, None, t_wake, 20_000_000)
        .expect("same caller wakes dormant ticket");
    assert_eq!(woken.ticket, issued.ticket);
    assert_eq!(woken.nonce, issued.nonce);
    assert_eq!(woken.expires_at_ms, 20_000_000 + woken.ttl_ms);
    assert!(store
        .validate_active_at(&issued.ticket, Some(7), t_wake + Duration::from_secs(60))
        .is_some());

    // After active TTL + 24h dormant window, renew fails with NotFound.
    let t_dead = t_wake + ACTIVE_TICKET_TTL + DORMANT_TICKET_TTL;
    assert_eq!(
        store.renew_at(&issued.ticket, &target, &caller, None, t_dead, 999_000_000),
        Err(RemoteFrameError::NotFound)
    );
}

#[test]
fn renew_and_revoke_enforce_caller_target_and_epoch_binding() {
    let store = RemoteFrameTickets::default();
    let t0 = Instant::now();
    let target_a = RemoteFrameTarget::Local {
        app_id: "app_a".into(),
    };
    let target_b = RemoteFrameTarget::Local {
        app_id: "app_b".into(),
    };
    let target_peer = RemoteFrameTarget::Peer {
        peer_id: "peer-1".into(),
        app_id: "app_a".into(),
    };
    let caller_1 = owner("fp-1", Some("phone-1"), Some(3));
    let caller_other_client = owner("fp-1", Some("phone-2"), Some(3));
    let caller_other_token = owner("fp-2", Some("phone-1"), Some(3));

    let issued = store
        .issue_at(target_a.clone(), caller_1.clone(), None, t0, 100)
        .unwrap();

    // Cross-app, cross-peer, different client, and different token all refused.
    assert_eq!(
        store.renew_at(&issued.ticket, &target_b, &caller_1, None, t0, 200),
        Err(RemoteFrameError::Forbidden)
    );
    assert_eq!(
        store.renew_at(&issued.ticket, &target_peer, &caller_1, None, t0, 200),
        Err(RemoteFrameError::Forbidden)
    );
    assert_eq!(
        store.renew_at(
            &issued.ticket,
            &target_a,
            &caller_other_client,
            None,
            t0,
            200
        ),
        Err(RemoteFrameError::Forbidden)
    );
    assert_eq!(
        store.renew_at(
            &issued.ticket,
            &target_a,
            &caller_other_token,
            None,
            t0,
            200
        ),
        Err(RemoteFrameError::Forbidden)
    );

    // Other client cannot revoke caller_1's ticket.
    assert!(!store.revoke_ticket(&issued.ticket, "app_a", &caller_other_client));
    assert!(!store.revoke_ticket(&issued.ticket, "app_b", &caller_1));
    assert!(store
        .validate_active_at(&issued.ticket, Some(3), t0)
        .is_some());

    // Changing remote_access_epoch (sign-out / rotation) permanently kills the ticket.
    let active = store
        .validate_active_at(&issued.ticket, Some(3), t0)
        .unwrap();
    assert!(store
        .validate_active_at(&issued.ticket, Some(4), t0)
        .is_none());
    assert!(*active.revoked.borrow());
    assert_eq!(
        store.renew_at(&issued.ticket, &target_a, &caller_1, None, t0, 300),
        Err(RemoteFrameError::NotFound)
    );
}

#[test]
fn app_close_and_peer_revoke_permanently_kill_active_and_dormant_tickets() {
    let store = RemoteFrameTickets::default();
    let t0 = Instant::now();
    let caller = owner("fp-1", Some("phone-1"), None);

    let local = store
        .issue_at(
            RemoteFrameTarget::Local {
                app_id: "app_1".into(),
            },
            caller.clone(),
            None,
            t0,
            100,
        )
        .unwrap();
    let peer = store
        .issue_at(
            RemoteFrameTarget::Peer {
                peer_id: "peer-x".into(),
                app_id: "app_1".into(),
            },
            caller.clone(),
            None,
            t0,
            100,
        )
        .unwrap();

    let local_active = store.validate_active_at(&local.ticket, None, t0).unwrap();
    store.revoke_app("app_1");
    assert!(*local_active.revoked.borrow());
    assert!(store.validate_active_at(&local.ticket, None, t0).is_none());
    assert_eq!(
        store.renew_at(
            &local.ticket,
            &RemoteFrameTarget::Local {
                app_id: "app_1".into()
            },
            &caller,
            None,
            t0,
            200
        ),
        Err(RemoteFrameError::NotFound)
    );
    // Local app close must not kill a peer app sharing the same app_id string.
    assert!(store.validate_active_at(&peer.ticket, None, t0).is_some());

    store.revoke_peer("peer-x");
    assert!(store.validate_active_at(&peer.ticket, None, t0).is_none());
}

#[test]
fn capacity_evicts_oldest_dormant_before_refusing_new_tickets() {
    let store = RemoteFrameTickets::default();
    let t0 = Instant::now();
    let caller = owner("fp-1", None, None);
    let target = RemoteFrameTarget::Local {
        app_id: "app_cap".into(),
    };

    let first = store
        .issue_at(target.clone(), caller.clone(), None, t0, 100)
        .unwrap();
    let t_later = t0 + ACTIVE_TICKET_TTL + Duration::from_secs(1);
    for i in 1..MAX_REMOTE_FRAME_TICKETS {
        store
            .issue_at(
                target.clone(),
                caller.clone(),
                None,
                t_later,
                100 + i as u64,
            )
            .unwrap();
    }
    // `first` is now dormant while the other 255 are active; issuing one more evicts `first`.
    let replacement = store
        .issue_at(target.clone(), caller.clone(), None, t_later, 999)
        .expect("oldest dormant ticket should be evicted");
    assert!(store
        .validate_active_at(&replacement.ticket, None, t_later)
        .is_some());
    assert_eq!(
        store.renew_at(&first.ticket, &target, &caller, None, t_later, 1000),
        Err(RemoteFrameError::NotFound)
    );

    // All 256 active -> next mint returns CapacityFull.
    assert_eq!(
        store.issue_at(target, caller, None, t_later, 1001),
        Err(RemoteFrameError::CapacityFull)
    );
}
