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

fn frozen_concierge_fixture(
    friend_char: char,
) -> (
    codeterm_service_core::service::test_fixture::ServiceFixture,
    String,
    String,
) {
    let (mut mux, root) = MultiplexerState::new();
    let friend = friend_char.to_string().repeat(64);
    {
        let tab = mux.get_tab_mut(&root).unwrap();
        tab.protected = false;
        tab.frozen = true;
        tab.restored_from_snapshot = false;
        tab.agent_booting = true;
        tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: "fixture-concierge".into(),
            session_id: root.clone(),
        };
        tab.boot_stage = Some(codeterm_types::pty::BootStage::AgentLaunching);
        tab.session_binding_nonce = Some("nonce-root".into());
        tab.neighbor_authority = Some(NeighborAuthority {
            uid: "owner".into(),
            friendship_id: friend.clone(),
            root_tab_id: None,
        });
    }
    let fixture = crate::test_support::fixture(mux);
    fixture.service.mux.write().get_tab_mut(&root).unwrap().cwd = Some(
        fixture
            .temp
            .path()
            .to_string_lossy()
            .into_owned(),
    );
    (fixture, root, friend)
}

fn granted_settings(friend: &str, root: &str) -> Settings {
    let mut settings = Settings::default();
    settings.bindings.insert(friend.into(), root.into());
    settings.permissions.insert(
        friend.into(),
        Permission {
            machine_access: MachineAccess::ReadOnly,
            ..Default::default()
        },
    );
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
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen, "refused wake must not unfreeze the tab");
        assert!(!tab.agent_booting, "refused wake must clear agent_booting");
        assert_eq!(tab.boot_stage, Some(codeterm_types::pty::BootStage::SpawnFailed));
        assert_eq!(tab.boot_failure_reason.as_deref(), Some(err.as_str()));
    }

    // Restoring permissions lets explicit retry pass the grant check and unfreeze the tab.
    let settings = granted_settings(&friend, &root);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    svc.wake_tab_on_request(&root)
        .expect("retry after grant must succeed");
    let mux = svc.mux.read();
    let tab = mux.get_tab(&root).unwrap();
    assert!(!tab.frozen, "retry after grant must unfreeze the tab");
    assert_ne!(tab.boot_stage, Some(codeterm_types::pty::BootStage::SpawnFailed));
    assert!(
        tab.boot_failure_reason.is_none(),
        "retry after grant must clear the prior restore-grant failure"
    );
}

#[test]
fn concierge_wake_waits_for_startup_receiver_and_grant_then_wakes_without_error() {
    let (fixture, root, friend) = frozen_concierge_fixture('d');
    let svc = &fixture.service;
    let wake_svc = svc.clone();
    let wake_root = root.clone();
    let handle = std::thread::spawn(move || wake_svc.wake_tab_on_request(&wake_root));

    assert!(
        wait_until(std::time::Duration::from_secs(2), || {
            svc.neighbor_restore_waiter_count_for_test() == 1
        }),
        "concierge wake should wait while receiving status is not known yet"
    );

    // Startup publishes receiver rows before concierge accounts finish loading.
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 1);
    assert!(
        wait_until(std::time::Duration::from_secs(2), || {
            svc.neighbor_restore_check_count_for_test() >= 2
                && svc.neighbor_restore_waiter_count_for_test() == 1
        }),
        "concierge wake must re-check and keep waiting until restore grants load for the account"
    );
    assert!(!handle.is_finished(), "wake must not fail before grants load");

    // Once grants arrive, the blocked wake finishes cleanly with no user action.
    let settings = granted_settings(&friend, &root);
    svc.remember_neighbor_concierge_accounts("owner", &settings);
    handle
        .join()
        .expect("wake thread panicked")
        .expect("concierge wake must succeed once startup status arrives");
    let mux = svc.mux.read();
    let tab = mux.get_tab(&root).unwrap();
    assert!(!tab.frozen, "concierge must unfreeze automatically");
    assert!(
        tab.boot_failure_reason.is_none(),
        "automatic startup wake must not record a failure"
    );
}

#[test]
fn concierge_wake_auto_retries_when_status_arrives_after_wait_bound() {
    let (fixture, root, friend) = frozen_concierge_fixture('e');
    let svc = &fixture.service;
    svc.set_neighbor_restore_wait_bound_for_test(Some(std::time::Duration::from_millis(10)));

    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(
        err.starts_with("receiver_status_unknown:"),
        "expected pending-status timeout error, got: {err}"
    );
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen);
        assert_eq!(tab.boot_stage, Some(codeterm_types::pty::BootStage::SpawnFailed));
    }

    // Late arrival of receiver status and restore grants must trigger an automatic wake.
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(true), 1);
    let settings = granted_settings(&friend, &root);
    svc.remember_neighbor_concierge_accounts("owner", &settings);

    assert!(
        wait_until(std::time::Duration::from_secs(2), || {
            let mux = svc.mux.read();
            mux.get_tab(&root)
                .is_some_and(|tab| !tab.frozen && tab.boot_failure_reason.is_none())
        }),
        "deferred concierge must wake automatically once Neighbors status arrives"
    );
}

#[test]
fn concierge_wake_refuses_immediately_for_known_no_reasons() {
    // 1. Receiving on another machine is a known refusal, not a pending startup wait.
    let (fixture, root, friend) = frozen_concierge_fixture('f');
    let svc = &fixture.service;
    svc.set_neighbor_friend_receiver_for_test(&friend, Some(false), 1);
    let started = std::time::Instant::now();
    let err = svc.wake_tab_on_request(&root).unwrap_err();
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "known refusal must not wait on the startup gate"
    );
    assert!(
        err.starts_with("receiving_elsewhere:"),
        "expected receiving_elsewhere refusal, got: {err}"
    );
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&root).unwrap();
        assert!(tab.frozen);
        assert_eq!(tab.boot_stage, Some(codeterm_types::pty::BootStage::SpawnFailed));
    }

    // 2. Neighbors disabled on this machine is also a known refusal.
    let (disabled_fixture, disabled_root, _) = frozen_concierge_fixture('0');
    let disabled_svc = &disabled_fixture.service;
    disabled_svc
        .ext::<crate::config::ConfigState>()
        .lock()
        .neighbors
        .enabled = false;
    let started = std::time::Instant::now();
    let err = disabled_svc.wake_tab_on_request(&disabled_root).unwrap_err();
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "disabled Neighbors must refuse immediately without waiting"
    );
    assert!(
        err.starts_with("neighbors_disabled:"),
        "expected neighbors_disabled refusal, got: {err}"
    );
}
