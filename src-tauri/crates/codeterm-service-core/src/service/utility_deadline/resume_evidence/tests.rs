use std::sync::mpsc;

use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{CloseRestoreTabState, LostCommandResume, ShellPurpose};
use crate::service::test_fixture::ServiceFixture;

fn fixture_with_opt_in_tab(
    attempt_id: &str,
    status: LostCommandResumeStatus,
    timeout_bound: bool,
) -> (ServiceFixture, String, String) {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let workspace = mux.find_workspace_for_tab(&owner).unwrap();
    let tab_id = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.purpose = if timeout_bound {
            ShellPurpose::Build
        } else {
            ShellPurpose::Dev
        };
        tab.restored_from_snapshot = true;
        tab.close_restore = Some(CloseRestoreTabState {
            utility_owner_tab_id: Some(owner.clone()),
            lost_command_resume: Some(LostCommandResume {
                attempt_id: attempt_id.into(),
                status,
                timeout_bound,
            }),
            command: Some("npm run dev".into()),
            stopped: true,
            ..Default::default()
        });
    }
    (ServiceFixture::new(mux), owner, tab_id)
}

#[test]
fn delayed_running_writer_cannot_resurrect_completed_reissued_or_replacement_attempt() {
    // 1. Delayed Running writer arriving after Completed leaves Completed intact and blocks replay.
    let (fixture, _owner, tab_id) =
        fixture_with_opt_in_tab("util_resume_a", LostCommandResumeStatus::Running, false);
    persist_resume_status(
        &fixture.service,
        &tab_id,
        "util_resume_a",
        LostCommandResumeStatus::Running,
        false,
    )
    .unwrap();
    let stale_running_snapshot = fixture.service.mux.read().to_session_snapshot();

    fixture.service.utility_command_finished(&tab_id).unwrap();
    // Simulate a delayed thread that captured Running under mux before completion finished.
    persist_resume_status(
        &fixture.service,
        &tab_id,
        "util_resume_a",
        LostCommandResumeStatus::Running,
        false,
    )
    .unwrap();
    match load_resume_evidence(&fixture.service, &tab_id) {
        LoadedResumeEvidence::Present(record) => {
            assert_eq!(record.attempt_id, "util_resume_a");
            assert_eq!(record.status, LostCommandResumeStatus::Completed);
        }
        _ => panic!("delayed Running writer must never overwrite Completed"),
    }

    // Restoring the stale Running snapshot against the surviving Completed evidence never replays.
    let restored_mux = MultiplexerState::from_session_snapshot(&stale_running_snapshot);
    let restored_fixture = ServiceFixture::new(restored_mux);
    let src = resume_evidence_path(&fixture.service, &tab_id);
    let dst = resume_evidence_path(&restored_fixture.service, &tab_id);
    std::fs::create_dir_all(dst.parent().unwrap()).unwrap();
    std::fs::copy(src, dst).unwrap();
    super::super::restore_with(
        &restored_fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, _cmd| panic!("Completed evidence must block stale Running replay"),
    );

    // 2. Delayed Running writer arriving after Reissued leaves Reissued intact.
    let (fixture2, _owner2, tab_id2) = fixture_with_opt_in_tab(
        "util_resume_reissued",
        LostCommandResumeStatus::Reissued,
        false,
    );
    persist_reissue_claim(&fixture2.service, &tab_id2, "util_resume_reissued", false).unwrap();
    persist_resume_status(
        &fixture2.service,
        &tab_id2,
        "util_resume_reissued",
        LostCommandResumeStatus::Running,
        false,
    )
    .unwrap();
    match load_resume_evidence(&fixture2.service, &tab_id2) {
        LoadedResumeEvidence::Present(record) => {
            assert_eq!(record.attempt_id, "util_resume_reissued");
            assert_eq!(record.status, LostCommandResumeStatus::Reissued);
        }
        _ => panic!("delayed Running writer must never overwrite Reissued"),
    }

    // 3. Delayed old-attempt Running/Completed/remove never clobber a replacement attempt.
    let (fixture3, _owner3, tab_id3) =
        fixture_with_opt_in_tab("util_resume_new", LostCommandResumeStatus::Running, true);
    persist_resume_status(
        &fixture3.service,
        &tab_id3,
        "util_resume_new",
        LostCommandResumeStatus::Running,
        true,
    )
    .unwrap();
    persist_resume_status(
        &fixture3.service,
        &tab_id3,
        "util_resume_old",
        LostCommandResumeStatus::Running,
        false,
    )
    .unwrap();
    persist_resume_status(
        &fixture3.service,
        &tab_id3,
        "util_resume_old",
        LostCommandResumeStatus::Completed,
        false,
    )
    .unwrap();
    // Stale timeout_bound=false Running writer for the same attempt cannot downgrade true -> false.
    persist_resume_status(
        &fixture3.service,
        &tab_id3,
        "util_resume_new",
        LostCommandResumeStatus::Running,
        false,
    )
    .unwrap();
    // Delayed removal while live attempt_new is Running keeps attempt_new intact.
    remove_resume_evidence_checked(&fixture3.service, &tab_id3);
    match load_resume_evidence(&fixture3.service, &tab_id3) {
        LoadedResumeEvidence::Present(record) => {
            assert_eq!(record.attempt_id, "util_resume_new");
            assert_eq!(record.status, LostCommandResumeStatus::Running);
            assert!(record.timeout_bound);
        }
        _ => panic!("replacement attempt evidence must stay intact"),
    }

    // Once tab is closed (or reused with PendingStart), removal cleans the old evidence.
    fixture3
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id3)
        .unwrap()
        .close_restore
        .as_mut()
        .unwrap()
        .lost_command_resume = Some(LostCommandResume {
        attempt_id: "util_resume_next".into(),
        status: LostCommandResumeStatus::PendingStart,
        timeout_bound: false,
    });
    remove_resume_evidence_checked(&fixture3.service, &tab_id3);
    assert!(matches!(
        load_resume_evidence(&fixture3.service, &tab_id3),
        LoadedResumeEvidence::Missing
    ));
}

#[test]
fn concurrent_inflight_running_write_does_not_hold_mux_and_serializes_before_completed() {
    let (fixture, _owner, tab_id) =
        fixture_with_opt_in_tab("util_resume_race", LostCommandResumeStatus::Running, false);
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();

    let svc1 = fixture.service.clone();
    let tab1 = tab_id.clone();
    let t1 = std::thread::spawn(move || {
        persist_resume_status_with(
            &svc1,
            &tab1,
            &ResumeEvidenceWriteRequest {
                attempt_id: "util_resume_race",
                status: LostCommandResumeStatus::Running,
                timeout_bound: false,
            },
            false,
            &|path, bytes| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                write_atomic_evidence(path, bytes)
            },
            &remove_file_if_present,
        )
        .unwrap();
    });

    // Wait deterministically until t1 is inside disk I/O while holding the per-path lock.
    entered_rx.recv().unwrap();
    // Mutating mux must succeed without blocking (proves zero disk I/O under mux).
    {
        let mut mux = fixture.service.mux.write();
        mux.get_tab_mut(&tab_id)
            .unwrap()
            .close_restore
            .as_mut()
            .unwrap()
            .lost_command_resume
            .as_mut()
            .unwrap()
            .status = LostCommandResumeStatus::Completed;
    }

    let svc2 = fixture.service.clone();
    let tab2 = tab_id.clone();
    let t2 = std::thread::spawn(move || {
        persist_resume_status(
            &svc2,
            &tab2,
            "util_resume_race",
            LostCommandResumeStatus::Completed,
            false,
        )
        .unwrap();
    });

    release_tx.send(()).unwrap();
    t1.join().unwrap();
    t2.join().unwrap();

    match load_resume_evidence(&fixture.service, &tab_id) {
        LoadedResumeEvidence::Present(record) => {
            assert_eq!(record.attempt_id, "util_resume_race");
            assert_eq!(record.status, LostCommandResumeStatus::Completed);
        }
        _ => panic!("serialized Completed write must win after in-flight Running write"),
    }

    // Reverse concurrent ordering: Completed holds the per-path lock in-flight while a delayed
    // Running writer contends for the same path; once released, Running revalidates and skips.
    let (fixture_rev, _owner_rev, tab_rev) =
        fixture_with_opt_in_tab("util_resume_rev", LostCommandResumeStatus::Completed, false);
    let (rev_entered_tx, rev_entered_rx) = mpsc::channel();
    let (rev_release_tx, rev_release_rx) = mpsc::channel();
    let svc_completed = fixture_rev.service.clone();
    let tab_completed = tab_rev.clone();
    let t_completed = std::thread::spawn(move || {
        persist_resume_status_with(
            &svc_completed,
            &tab_completed,
            &ResumeEvidenceWriteRequest {
                attempt_id: "util_resume_rev",
                status: LostCommandResumeStatus::Completed,
                timeout_bound: false,
            },
            false,
            &|path, bytes| {
                rev_entered_tx.send(()).unwrap();
                rev_release_rx.recv().unwrap();
                write_atomic_evidence(path, bytes)
            },
            &remove_file_if_present,
        )
        .unwrap();
    });
    rev_entered_rx.recv().unwrap();
    let svc_stale_running = fixture_rev.service.clone();
    let tab_stale_running = tab_rev.clone();
    let t_stale_running = std::thread::spawn(move || {
        persist_resume_status(
            &svc_stale_running,
            &tab_stale_running,
            "util_resume_rev",
            LostCommandResumeStatus::Running,
            false,
        )
        .unwrap();
    });
    rev_release_tx.send(()).unwrap();
    t_completed.join().unwrap();
    t_stale_running.join().unwrap();

    match load_resume_evidence(&fixture_rev.service, &tab_rev) {
        LoadedResumeEvidence::Present(record) => {
            assert_eq!(record.attempt_id, "util_resume_rev");
            assert_eq!(record.status, LostCommandResumeStatus::Completed);
        }
        _ => panic!("delayed Running writer contending behind Completed must never resurrect"),
    }
}

#[test]
fn completion_write_failure_invalidates_stale_running_evidence_fail_closed() {
    let (fixture, _owner, tab_id) = fixture_with_opt_in_tab(
        "util_resume_failclose",
        LostCommandResumeStatus::Running,
        false,
    );
    persist_resume_status(
        &fixture.service,
        &tab_id,
        "util_resume_failclose",
        LostCommandResumeStatus::Running,
        false,
    )
    .unwrap();
    let stale_running_snapshot = fixture.service.mux.read().to_session_snapshot();

    // Advance live state to Completed, then fail the Completed write while removal succeeds.
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .close_restore
        .as_mut()
        .unwrap()
        .lost_command_resume
        .as_mut()
        .unwrap()
        .status = LostCommandResumeStatus::Completed;

    let err = persist_resume_status_with(
        &fixture.service,
        &tab_id,
        &ResumeEvidenceWriteRequest {
            attempt_id: "util_resume_failclose",
            status: LostCommandResumeStatus::Completed,
            timeout_bound: false,
        },
        false,
        &|_, _| Err("disk full".into()),
        &remove_file_if_present,
    )
    .unwrap_err();
    assert!(err.contains("disk full"));
    assert!(err.contains("removed stale evidence fail-closed"));
    assert!(matches!(
        load_resume_evidence(&fixture.service, &tab_id),
        LoadedResumeEvidence::Missing
    ));

    // Restoring the stale Running snapshot against Missing evidence refuses replay fail-closed.
    let restored_mux = MultiplexerState::from_session_snapshot(&stale_running_snapshot);
    let restored_fixture = ServiceFixture::new(restored_mux);
    super::super::restore_with(
        &restored_fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, _cmd| panic!("invalidated evidence must block stale replay"),
    );

    // Double failure (both write and removal fail) surfaces both errors honestly.
    let both_err = persist_resume_status_with(
        &fixture.service,
        &tab_id,
        &ResumeEvidenceWriteRequest {
            attempt_id: "util_resume_failclose",
            status: LostCommandResumeStatus::Completed,
            timeout_bound: false,
        },
        false,
        &|_, _| Err("read-only fs".into()),
        &|_| Err("unlink refused".into()),
    )
    .unwrap_err();
    assert!(both_err.contains("read-only fs"));
    assert!(both_err.contains("unlink refused"));
}

#[test]
fn reissue_claim_refuses_stale_or_replaced_attempt() {
    let (fixture, _owner, tab_id) =
        fixture_with_opt_in_tab("util_resume_live", LostCommandResumeStatus::Running, true);
    persist_resume_status(
        &fixture.service,
        &tab_id,
        "util_resume_live",
        LostCommandResumeStatus::Running,
        true,
    )
    .unwrap();

    let err =
        persist_reissue_claim(&fixture.service, &tab_id, "util_resume_stale", true).unwrap_err();
    assert!(err.contains("attempt changed"));
    match load_resume_evidence(&fixture.service, &tab_id) {
        LoadedResumeEvidence::Present(record) => {
            assert_eq!(record.attempt_id, "util_resume_live");
            assert_eq!(record.status, LostCommandResumeStatus::Running);
        }
        _ => panic!("rejected stale claim must not modify live attempt evidence"),
    }
}
