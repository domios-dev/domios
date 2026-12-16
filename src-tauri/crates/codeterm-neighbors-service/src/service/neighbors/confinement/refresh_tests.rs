use super::*;
use crate::multiplexer::{state::MultiplexerState, types::NeighborAuthority};

#[test]
fn account_refresh_keeps_root_and_child_authorized_until_atomic_publication() {
    for access in [
        MachineAccess::ReadOnly,
        MachineAccess::Folder,
        MachineAccess::Full,
    ] {
        let (mut mux, root) = MultiplexerState::new();
        let workspace = mux.find_workspace_for_tab(&root).unwrap();
        let child = mux.create_tab(&workspace).unwrap();
        let foreign = mux.create_tab(&workspace).unwrap();
        let friend = "a".repeat(64);
        let other_friend = "b".repeat(64);
        for (id, uid, friendship, parent) in [
            (&root, "owner", &friend, None),
            (&child, "owner", &friend, Some(root.clone())),
            (&foreign, "other-owner", &other_friend, None),
        ] {
            let tab = mux.get_tab_mut(id).unwrap();
            tab.session_binding_nonce = Some(format!("nonce-{id}"));
            tab.neighbor_authority = Some(NeighborAuthority {
                uid: uid.into(),
                friendship_id: friendship.clone(),
                root_tab_id: parent,
            });
        }
        let fixture = crate::test_support::fixture(mux);
        let svc = &fixture.service;
        for friendship in [&friend, &other_friend] {
            svc.set_neighbor_friend_receiver_for_test(friendship, Some(true), 1);
        }
        let mut settings = Settings::default();
        settings.bindings.insert(friend.clone(), root.clone());
        settings.permissions.insert(
            friend.clone(),
            Permission {
                machine_access: access,
                ..Default::default()
            },
        );
        svc.remember_neighbor_concierge_accounts("owner", &settings);
        svc.remember_neighbor_restore_grant(&foreign, MachineAccess::Full);
        let bypass = access == MachineAccess::Full;
        let check = || {
            assert_eq!(svc.neighbor_restore_access(&root).unwrap(), access);
            for tab in [&root, &child] {
                assert!(svc.require_neighbor_restore_grant(tab, bypass).is_ok());
                assert!(svc.require_neighbor_restore_grant(tab, !bypass).is_err());
            }
            assert!(svc.require_neighbor_restore_grant(&foreign, true).is_ok());
        };
        svc.refresh_neighbor_restore_grants("owner", &settings, check);
        check();

        settings
            .permissions
            .get_mut(&friend)
            .unwrap()
            .machine_access = MachineAccess::ReadOnly;
        svc.refresh_neighbor_restore_grants("owner", &settings, check);
        for tab in [&root, &child] {
            assert!(svc.require_neighbor_restore_grant(tab, false).is_ok());
            assert!(svc.require_neighbor_restore_grant(tab, true).is_err());
        }
        assert_eq!(
            svc.neighbor_restore_access(&root).unwrap(),
            MachineAccess::ReadOnly
        );
        svc.refresh_neighbor_restore_grants("owner", &Settings::default(), || {
            assert!(svc.require_neighbor_restore_grant(&root, false).is_ok());
        });
        assert_eq!(
            svc.require_neighbor_restore_grant(&root, false)
                .unwrap_err(),
            codeterm_neighbors::Error::RestoreGrantRequired.to_string()
        );
        assert!(svc.require_neighbor_restore_grant(&child, false).is_err());
        assert!(svc.require_neighbor_restore_grant(&foreign, true).is_ok());
    }
}

#[test]
fn account_refresh_cannot_retag_foreign_roots_or_bypass_receiver_and_nonce_checks() {
    let (mut mux, root) = MultiplexerState::new();
    let friend = "a".repeat(64);
    let tab = mux.get_tab_mut(&root).unwrap();
    tab.session_binding_nonce = Some("own-nonce".into());
    tab.neighbor_authority = Some(NeighborAuthority {
        uid: "owner".into(),
        friendship_id: friend.clone(),
        root_tab_id: None,
    });
    let fixture = crate::test_support::fixture(mux);
    let svc = &fixture.service;
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 1);
    let mut settings = Settings::default();
    settings.bindings.insert(friend.clone(), root.clone());
    settings
        .permissions
        .insert(friend.clone(), Permission::default());
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    svc.refresh_neighbor_restore_grants("foreign-owner", &settings, || {});
    assert!(svc.require_neighbor_restore_grant(&root, false).is_ok());
    assert!(svc.require_neighbor_restore_grant(&root, true).is_err());
    svc.mux
        .write()
        .get_tab_mut(&root)
        .unwrap()
        .session_binding_nonce = Some("new-nonce".into());
    assert!(svc.require_neighbor_restore_grant(&root, false).is_err());
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    assert!(svc.require_neighbor_restore_grant(&root, false).is_ok());
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(false), 2);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    assert!(svc.require_neighbor_restore_grant(&root, false).is_err());
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 3);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    svc.refresh_neighbor_restore_grants("owner", &settings, || {
        svc.neighbor_cell()
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 3);
    });
    assert!(svc.require_neighbor_restore_grant(&root, false).is_err());
}

fn configure_frozen_concierge_tab(mux: &mut MultiplexerState, tab_id: &str, friend: &str) {
    let tab = mux.get_tab_mut(tab_id).unwrap();
    tab.protected = false;
    tab.frozen = true;
    tab.restored_from_snapshot = false;
    tab.agent_booting = true;
    tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
        plugin_id: "fixture-concierge".into(),
        session_id: tab_id.to_owned(),
    };
    tab.boot_stage = Some(codeterm_types::pty::BootStage::AgentLaunching);
    tab.session_binding_nonce = Some(format!("nonce-{tab_id}"));
    tab.neighbor_authority = Some(NeighborAuthority {
        uid: "owner".into(),
        friendship_id: friend.to_owned(),
        root_tab_id: None,
    });
}

fn frozen_concierge_fixture(
    friend_char: char,
) -> (
    codeterm_service_core::service::test_fixture::ServiceFixture,
    String,
    String,
) {
    let (mut mux, root) = MultiplexerState::new();
    let friend = friend_char.to_string().repeat(64);
    configure_frozen_concierge_tab(&mut mux, &root, &friend);
    let fixture = crate::test_support::fixture(mux);
    fixture.service.mux.write().get_tab_mut(&root).unwrap().cwd =
        Some(fixture.temp.path().to_string_lossy().into_owned());
    (fixture, root, friend)
}

fn granted_settings(entries: &[(&str, &str)]) -> Settings {
    let mut settings = Settings::default();
    for (friend, root) in entries {
        settings.bindings.insert((*friend).into(), (*root).into());
        settings.permissions.insert(
            (*friend).into(),
            Permission {
                machine_access: MachineAccess::ReadOnly,
                ..Default::default()
            },
        );
    }
    settings
}

fn wait_until(deadline: std::time::Duration, mut ready: impl FnMut() -> bool) -> bool {
    let end = std::time::Instant::now() + deadline;
    while std::time::Instant::now() < end {
        if ready() {
            return true;
        }
        std::thread::yield_now();
    }
    ready()
}

#[test]
fn refused_concierge_wake_records_failure_and_recovers_on_retry_after_grant() {
    let (fixture, root, friend) = frozen_concierge_fixture('c');
    let svc = &fixture.service;
    // Receiver is known here and grants are loaded, so a missing grant is a known refusal.
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 1);
    svc.remember_neighbor_concierge_accounts("owner", &Settings::default());

    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(
        err.starts_with("neighbor_restore_grant_required:"),
        "unexpected wake error: {err}"
    );
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen, "refused wake must not unfreeze the tab");
        assert!(!tab.agent_booting, "refused wake must clear agent_booting");
        assert_eq!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::SpawnFailed)
        );
        assert_eq!(tab.boot_failure_reason.as_deref(), Some(err.as_str()));
    }

    // Restoring permissions lets explicit retry pass the grant check and unfreeze the tab.
    let settings = granted_settings(&[(&friend, &root)]);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    svc.wake_tab_on_request(&root)
        .expect("retry after grant must succeed");
    let mux = svc.mux.read();
    let tab = mux.get_tab(&root).unwrap();
    assert!(!tab.frozen, "retry after grant must unfreeze the tab");
    assert_ne!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
    assert!(
        tab.boot_failure_reason.is_none(),
        "retry after grant must clear the prior restore-grant failure"
    );
}

#[test]
fn concierge_wake_queues_on_unknown_status_and_wakes_when_late_status_arrives() {
    let (fixture, root, friend) = frozen_concierge_fixture('d');
    let svc = &fixture.service;

    // Opening before Neighbors loads returns immediately without blocking or marking SpawnFailed.
    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(
        err.starts_with("receiver_status_unknown:"),
        "expected pending status, got: {err}"
    );
    assert!(svc.neighbor_restore_waiting_contains_for_test(&root));
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen);
        assert_ne!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::SpawnFailed)
        );
        assert!(tab.boot_failure_reason.is_none());
    }

    // Receiver rows arrive first; tab stays queued until grants load without failing.
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 1);
    assert!(svc.neighbor_restore_waiting_contains_for_test(&root));
    assert_ne!(
        svc.mux.read().get_tab(&root).unwrap().boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );

    // Grants arrive later -> waiting concierge wakes automatically on the daemon pool.
    let settings = granted_settings(&[(&friend, &root)]);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    assert!(
        wait_until(std::time::Duration::from_secs(2), || {
            let mux = svc.mux.read();
            mux.get_tab(&root)
                .is_some_and(|tab| !tab.frozen && tab.boot_failure_reason.is_none())
        }),
        "waiting concierge must wake automatically once late status and grant arrive"
    );
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
}

#[test]
fn three_concierges_waiting_at_once_wake_cleanly_when_status_arrives() {
    let (mut mux, tab1) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&tab1).unwrap();
    let tab2 = mux.create_tab(&workspace).unwrap();
    let tab3 = mux.create_tab(&workspace).unwrap();
    let f1 = "1".repeat(64);
    let f2 = "2".repeat(64);
    let f3 = "3".repeat(64);
    for (id, friend) in [(&tab1, &f1), (&tab2, &f2), (&tab3, &f3)] {
        configure_frozen_concierge_tab(&mut mux, id, friend);
    }
    let fixture = crate::test_support::fixture(mux);
    let svc = &fixture.service;
    let cwd = fixture.temp.path().to_string_lossy().into_owned();
    for id in [&tab1, &tab2, &tab3] {
        svc.mux.write().get_tab_mut(id).unwrap().cwd = Some(cwd.clone());
        let err = svc.wake_tab_on_request(id).unwrap_err();
        assert!(err.starts_with("receiver_status_unknown:"), "got: {err}");
    }
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 3);

    for friend in [&f1, &f2, &f3] {
        svc.set_neighbor_friend_receiver_for_test(friend, Some(true), 1);
    }
    let settings = granted_settings(&[(&f1, &tab1), (&f2, &tab2), (&f3, &tab3)]);
    svc.remember_neighbor_concierge_accounts("owner", &settings);

    assert!(
        wait_until(std::time::Duration::from_secs(2), || {
            let mux = svc.mux.read();
            [&tab1, &tab2, &tab3].iter().all(|id| {
                mux.get_tab(id)
                    .is_some_and(|tab| !tab.frozen && tab.boot_failure_reason.is_none())
            })
        }),
        "all three waiting concierges must wake automatically when status arrives"
    );
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
}

#[test]
fn closing_waiting_concierge_removes_it_from_waiting_list() {
    let (fixture, root, friend) = frozen_concierge_fixture('e');
    let svc = &fixture.service;
    let _ = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(svc.neighbor_restore_waiting_contains_for_test(&root));

    svc.neighbors().forget_neighbor_restore_wake(&root);
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);

    // Later status arrival must not re-add or wake the closed tab.
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 1);
    let settings = granted_settings(&[(&friend, &root)]);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
    assert!(svc.mux.read().get_tab(&root).unwrap().frozen);
}

#[test]
fn sign_out_while_waiting_settles_concierge_immediately() {
    let (fixture, root, _) = frozen_concierge_fixture('f');
    let svc = &fixture.service;
    let _ = svc.wake_tab_on_request(&root).unwrap_err();
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 1);

    // Sign-out clears the waiting list and settles the tab with session_revoked.
    svc.neighbor_identity_changed();
    svc.settle_neighbor_restore_startup(
        None,
        Some(codeterm_neighbors::Error::SessionRevoked.to_string()),
    );
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen);
        assert_eq!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::SpawnFailed)
        );
        assert!(tab
            .boot_failure_reason
            .as_deref()
            .is_some_and(|r| r.starts_with("session_revoked:")));
    }

    // Re-opening while signed out settles immediately and never re-queues.
    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(err.starts_with("session_revoked:"), "got: {err}");
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
}

#[test]
fn disabling_neighbors_while_waiting_settles_concierge_with_disabled() {
    let (fixture, root, _) = frozen_concierge_fixture('0');
    let svc = &fixture.service;
    let _ = svc.wake_tab_on_request(&root).unwrap_err();
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 1);

    svc.ext::<crate::config::ConfigState>()
        .lock()
        .neighbors
        .enabled = false;
    svc.neighbors_config_changed();

    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen);
        assert_eq!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::SpawnFailed)
        );
        assert!(tab
            .boot_failure_reason
            .as_deref()
            .is_some_and(|r| r.starts_with("neighbors_disabled:")));
    }

    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(err.starts_with("neighbors_disabled:"), "got: {err}");
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
}

#[test]
fn unfriended_concierge_settles_when_startup_ends_and_never_requeues() {
    let (fixture, root, _) = frozen_concierge_fixture('9');
    let svc = &fixture.service;
    let _ = svc.wake_tab_on_request(&root).unwrap_err();
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 1);

    // Startup finishes without this friendship in the receiver list.
    svc.settle_neighbor_restore_startup(Some("owner"), None);
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen);
        assert_eq!(
            tab.boot_stage,
            Some(codeterm_types::pty::BootStage::SpawnFailed)
        );
        assert!(tab
            .boot_failure_reason
            .as_deref()
            .is_some_and(|r| r.starts_with("neighbor_restore_grant_required:")));
    }

    // Re-opening after startup has ended settles immediately and never re-enters waiting.
    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(
        err.starts_with("neighbor_restore_grant_required:"),
        "got: {err}"
    );
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
}

#[test]
fn concierge_wake_refuses_immediately_when_receiving_elsewhere() {
    let (fixture, root, friend) = frozen_concierge_fixture('8');
    let svc = &fixture.service;
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(false), 1);

    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(err.starts_with("receiving_elsewhere:"), "got: {err}");
    assert_eq!(svc.neighbor_restore_waiting_count_for_test(), 0);
    let mux = svc.mux.read();
    let tab = mux.get_tab(&root).unwrap();
    assert!(tab.frozen);
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::SpawnFailed)
    );
}
