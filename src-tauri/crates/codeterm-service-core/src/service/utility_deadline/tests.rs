use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{
    CloseRestoreTabState, LostCommandResume, LostCommandResumeStatus, ShellPurpose,
};
use crate::service::spawn::SpawnTabSpec;
use crate::service::test_fixture::ServiceFixture;
use crate::service::ShellCommandSubmission;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn shell_marks_arm_cancel_and_restart_preserves_the_tab() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = ServiceFixture::new(mux);
    drop(fixture.bind_recorded_agent_recipient(&owner, "timeout-session", "timeout-nonce"));
    let (notice_sent, notice_received) = mpsc::channel();
    let _delivery = super::super::agent_delivery_outbox::test_boundary::Boundary::install(
        &owner,
        Arc::new(move |payload| {
            notice_sent
                .send(payload.transport.body().to_string())
                .map_err(|error| error.to_string())
        }),
        Arc::new(|| {}),
    );
    let shell = fixture
        .service
        .spawn_visible_shell_impl(SpawnTabSpec {
            creator_tab_id: Some(owner.clone()),
            purpose: ShellPurpose::Build,
            timeout: Some("60m".into()),
            title: Some("Deadline".into()),
            ..Default::default()
        })
        .unwrap();
    let initial = fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .unwrap();
    assert_eq!(initial["duration_ms"], 3_600_000);
    assert!(initial["deadline_ms"].is_null());
    assert!(fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .unwrap()["deadline_ms"]
        .is_null());
    let pty = "fixture-deadline-pty";
    {
        let mut mux = fixture.service.mux.write();
        mux.link_pty(&shell.tab_id, pty.into());
        let tab = mux.get_tab_mut(&shell.tab_id).unwrap();
        tab.shell_integration_nonce = None;
    }
    let admission = crate::service::pty_io::utility_command::UtilityCommandAdmission::begin(
        &fixture.service,
        pty,
    )
    .unwrap();
    admission.mark_written();
    drop(admission);
    fixture.service.process_pty_output(
        pty,
        b"\x1b]133;A\x07\x1b]633;E;opaque-command;\x07\x1b]133;C\x07",
    );
    let running = fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .unwrap();
    assert_eq!(
        running["deadline_ms"].as_u64().unwrap() - running["started_ms"].as_u64().unwrap(),
        3_600_000
    );
    assert_eq!(running["command"], "opaque-command");
    fixture
        .service
        .set_utility_timeout(&shell.tab_id, &owner, "120m")
        .unwrap();
    let extended = fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .unwrap();
    assert_eq!(extended["started_ms"], running["started_ms"]);
    assert_eq!(
        extended["deadline_ms"].as_u64().unwrap() - running["started_ms"].as_u64().unwrap(),
        7_200_000
    );
    fixture.service.process_pty_output(pty, b"\x1b]133;D;0\x07");
    let idle = fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .unwrap();
    assert!(idle["deadline_ms"].is_null());
    assert!(idle["started_ms"].is_null());
    assert!(!COMMANDS.lock().contains_key(&shell.tab_id));
    fixture.service.process_pty_output(
        pty,
        b"\x1b]133;A\x07\x1b]633;E;second-opaque-command;\x07\x1b]133;C\x07",
    );
    let current = ARMED.lock().get(&shell.tab_id).unwrap().deadline.clone();
    assert!(current.model.started_ms.unwrap() >= running["started_ms"].as_u64().unwrap());
    let before = fixture
        .service
        .mux
        .read()
        .get_tab(&shell.tab_id)
        .unwrap()
        .clone();
    fixture.service.expire_utility_timeout(current);
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&shell.tab_id).unwrap();
        assert_eq!(tab.id, before.id);
        assert_eq!(tab.title, before.title);
        assert_eq!(tab.purpose, before.purpose);
        assert_eq!(tab.cwd, before.cwd);
        assert_ne!(tab.pty_id, before.pty_id);
    }
    let notice = notice_received
        .recv_timeout(Duration::from_secs(1))
        .unwrap();
    assert!(notice.contains("second-opaque-command"));
    assert!(notice.contains("command elapsed:"));
    assert!(notice.contains("deadline_ms:"));
    assert!(notice_received.try_recv().is_err());
    let persisted: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path(&fixture.service, &shell.tab_id)).unwrap())
            .unwrap();
    assert!(persisted["deadline_ms"].is_null());
    assert_eq!(persisted["duration_ms"], 7_200_000);
    fixture
        .service
        .set_utility_timeout(&shell.tab_id, &owner, "none")
        .unwrap();
    assert!(fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .is_none());
    assert!(!path(&fixture.service, &shell.tab_id).exists());
    fixture.service.close_tab(&shell.tab_id).unwrap();
}

#[test]
fn dev_servers_refuse_a_command_timeout() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = ServiceFixture::new(mux);
    let shell = fixture
        .service
        .spawn_visible_shell_impl(SpawnTabSpec {
            creator_tab_id: Some(owner.clone()),
            purpose: ShellPurpose::Dev,
            ..Default::default()
        })
        .unwrap();
    assert!(fixture
        .service
        .set_utility_timeout(&shell.tab_id, &owner, "60m")
        .is_err());
    assert!(fixture
        .service
        .utility_deadline_snapshot(&shell.tab_id)
        .is_none());
    fixture.service.close_tab(&shell.tab_id).unwrap();
}

fn copy_deadline_file(from: &ServiceContext, to: &ServiceContext, tab_id: &str) {
    let src = path(from, tab_id);
    let dst = path(to, tab_id);
    std::fs::create_dir_all(dst.parent().unwrap()).unwrap();
    std::fs::copy(src, dst).unwrap();
}

fn bind_owner_notice_channel(
    fixture: &ServiceFixture,
    owner: &str,
    session: &str,
    nonce: &str,
) -> (
    super::super::agent_delivery_outbox::test_boundary::Boundary,
    mpsc::Receiver<String>,
) {
    drop(fixture.bind_recorded_agent_recipient(owner, session, nonce));
    let (notice_sent, notice_received) = mpsc::channel();
    let boundary = super::super::agent_delivery_outbox::test_boundary::Boundary::install(
        owner,
        Arc::new(move |payload| {
            notice_sent
                .send(payload.transport.body().to_string())
                .map_err(|error| error.to_string())
        }),
        Arc::new(|| {}),
    );
    (boundary, notice_received)
}

#[test]
fn opt_in_lost_command_reissues_once_preserves_timeout_and_reports() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = ServiceFixture::new(mux);
    let shell = fixture
        .service
        .spawn_visible_shell_impl(SpawnTabSpec {
            creator_tab_id: Some(owner.clone()),
            purpose: ShellPurpose::Build,
            timeout: Some("60m".into()),
            title: Some("ReleaseTrain".into()),
            ..Default::default()
        })
        .unwrap();
    let attempt_id = "util_resume_release_train".to_string();
    let pty = "fixture-opt-in-pty";
    {
        let mut mux = fixture.service.mux.write();
        mux.link_pty(&shell.tab_id, pty.into());
        let tab = mux.get_tab_mut(&shell.tab_id).unwrap();
        tab.shell_integration_nonce = None;
        tab.close_restore = Some(CloseRestoreTabState {
            utility_owner_tab_id: Some(owner.clone()),
            lost_command_resume: Some(LostCommandResume {
                attempt_id: attempt_id.clone(),
                status: LostCommandResumeStatus::PendingStart,
            }),
            command: Some("bash build.sh release-train".into()),
            ..Default::default()
        });
    }
    let guard = fixture
        .service
        .begin_opt_in_utility_launch(&shell.tab_id, pty);
    fixture.service.process_pty_output(
        pty,
        b"\x1b]133;A\x07\x1b]633;E;bash build.sh release-train;\x07\x1b]133;C\x07",
    );
    drop(guard);
    {
        let mux = fixture.service.mux.read();
        let resume = mux
            .get_tab(&shell.tab_id)
            .unwrap()
            .close_restore
            .as_ref()
            .unwrap()
            .lost_command_resume
            .as_ref()
            .unwrap();
        assert_eq!(resume.status, LostCommandResumeStatus::Running);
    }

    fixture.service.capture_shutdown_shells();
    let snapshot = fixture.service.mux.read().to_session_snapshot();
    let restored_mux = MultiplexerState::from_session_snapshot(&snapshot);
    let restored_fixture = ServiceFixture::new(restored_mux);
    copy_deadline_file(&fixture.service, &restored_fixture.service, &shell.tab_id);
    let _ = fixture.service.cancel_utility_timeout(&shell.tab_id);
    fixture.service.forget_utility_command(&shell.tab_id);

    let (_delivery, notices) = bind_owner_notice_channel(
        &restored_fixture,
        &owner,
        "opt-in-restore-session",
        "opt-in-restore-nonce",
    );
    let calls = Mutex::new(Vec::<(String, String)>::new());
    restore_with(
        &restored_fixture.service,
        &|_| Ok(()),
        &|svc, _claim, tab_id, command| {
            let deadline = svc
                .utility_deadline_snapshot(tab_id)
                .expect("timeout must be re-armed before bootstrap");
            assert_eq!(deadline["duration_ms"], 3_600_000);
            assert!(deadline["started_ms"].is_null());
            {
                let mux = svc.mux.read();
                let tab = mux.get_tab(tab_id).unwrap();
                let restore = tab.close_restore.as_ref().unwrap();
                assert!(!restore.stopped);
                assert!(!tab.restored_from_snapshot);
                assert_eq!(
                    restore.lost_command_resume.as_ref().unwrap().status,
                    LostCommandResumeStatus::Reissued
                );
            }
            calls.lock().push((tab_id.to_string(), command.to_string()));
            ShellCommandSubmission::attempt("fresh-shell-pty", |queued| {
                queued.set(command.len());
                Ok(())
            })
        },
    );

    assert_eq!(
        calls.lock().as_slice(),
        &[(
            shell.tab_id.clone(),
            "bash build.sh release-train".to_string()
        )]
    );
    let notice = notices.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(notice.contains("running command lost during daemon restart"));
    assert!(notice.contains("bash build.sh release-train"));
    assert!(notice.contains(&attempt_id));
    assert!(notice.contains("re-issued once to fresh shell"));
    assert!(notice.contains("pty: fresh-shell-pty"));
    assert!(notice.contains("status: submitted"));

    restore_with(
        &restored_fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, _command| panic!("second restore must never replay"),
    );
    assert_eq!(calls.lock().len(), 1);
    let _ = restored_fixture
        .service
        .cancel_utility_timeout(&shell.tab_id);
}

#[test]
fn non_opt_in_lost_command_reports_without_reissue() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = ServiceFixture::new(mux);
    let shell = fixture
        .service
        .spawn_visible_shell_impl(SpawnTabSpec {
            creator_tab_id: Some(owner.clone()),
            purpose: ShellPurpose::Build,
            timeout: Some("30m".into()),
            ..Default::default()
        })
        .unwrap();
    let pty = "fixture-non-opt-in-pty";
    {
        let mut mux = fixture.service.mux.write();
        mux.link_pty(&shell.tab_id, pty.into());
        mux.get_tab_mut(&shell.tab_id)
            .unwrap()
            .shell_integration_nonce = None;
    }
    fixture.service.process_pty_output(
        pty,
        b"\x1b]133;A\x07\x1b]633;E;non-opt-in-job;\x07\x1b]133;C\x07",
    );

    fixture.service.capture_shutdown_shells();
    let restored_mux =
        MultiplexerState::from_session_snapshot(&fixture.service.mux.read().to_session_snapshot());
    let restored_fixture = ServiceFixture::new(restored_mux);
    copy_deadline_file(&fixture.service, &restored_fixture.service, &shell.tab_id);
    let _ = fixture.service.cancel_utility_timeout(&shell.tab_id);
    fixture.service.forget_utility_command(&shell.tab_id);

    let (_delivery, notices) = bind_owner_notice_channel(
        &restored_fixture,
        &owner,
        "non-opt-in-session",
        "non-opt-in-nonce",
    );
    let bootstrap_calls = AtomicUsize::new(0);
    restore_with(
        &restored_fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, _command| {
            bootstrap_calls.fetch_add(1, Ordering::SeqCst);
            unreachable!("non-opt-in command must not bootstrap");
        },
    );

    assert_eq!(bootstrap_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        notices.recv_timeout(Duration::from_secs(1)).unwrap(),
        format!(
            "Shell {} running command lost during daemon restart; command: non-opt-in-job",
            shell.tab_id
        )
    );
    assert_eq!(
        restored_fixture
            .service
            .utility_deadline_snapshot(&shell.tab_id)
            .unwrap()["duration_ms"],
        1_800_000
    );
    let _ = restored_fixture
        .service
        .cancel_utility_timeout(&shell.tab_id);
}

#[test]
fn completed_and_uncertain_opt_in_commands_never_replay_on_restore() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let fixture = ServiceFixture::new(mux);
    let completed_shell = fixture
        .service
        .spawn_visible_shell_impl(SpawnTabSpec {
            creator_tab_id: Some(owner.clone()),
            purpose: ShellPurpose::Build,
            timeout: Some("30m".into()),
            ..Default::default()
        })
        .unwrap();
    let uncertain_shell = fixture
        .service
        .spawn_visible_shell_impl(SpawnTabSpec {
            creator_tab_id: Some(owner.clone()),
            purpose: ShellPurpose::Qa,
            ..Default::default()
        })
        .unwrap();

    let completed_pty = "fixture-completed-pty";
    {
        let mut mux = fixture.service.mux.write();
        mux.link_pty(&completed_shell.tab_id, completed_pty.into());
        let tab = mux.get_tab_mut(&completed_shell.tab_id).unwrap();
        tab.shell_integration_nonce = None;
        tab.close_restore = Some(CloseRestoreTabState {
            utility_owner_tab_id: Some(owner.clone()),
            lost_command_resume: Some(LostCommandResume {
                attempt_id: "util_resume_completed".into(),
                status: LostCommandResumeStatus::PendingStart,
            }),
            command: Some("bash build.sh release-train".into()),
            ..Default::default()
        });
        let uncertain = mux.get_tab_mut(&uncertain_shell.tab_id).unwrap();
        uncertain.close_restore = Some(CloseRestoreTabState {
            utility_owner_tab_id: Some(owner.clone()),
            lost_command_resume: Some(LostCommandResume {
                attempt_id: "util_resume_uncertain".into(),
                status: LostCommandResumeStatus::PendingStart,
            }),
            command: Some("bash build.sh uncertain".into()),
            ..Default::default()
        });
    }

    let guard = fixture
        .service
        .begin_opt_in_utility_launch(&completed_shell.tab_id, completed_pty);
    fixture.service.process_pty_output(
        completed_pty,
        b"\x1b]133;A\x07\x1b]633;E;bash build.sh release-train;\x07\x1b]133;C\x07\x1b]133;D;0\x07",
    );
    drop(guard);
    fixture.service.process_pty_output(
        completed_pty,
        b"\x1b]133;A\x07\x1b]633;E;human-followup;\x07\x1b]133;C\x07",
    );
    fixture
        .service
        .disarm_pending_opt_in_utility_launch(&uncertain_shell.tab_id);

    fixture.service.capture_shutdown_shells();
    let restored_mux =
        MultiplexerState::from_session_snapshot(&fixture.service.mux.read().to_session_snapshot());
    let restored_fixture = ServiceFixture::new(restored_mux);
    copy_deadline_file(
        &fixture.service,
        &restored_fixture.service,
        &completed_shell.tab_id,
    );
    let _ = fixture
        .service
        .cancel_utility_timeout(&completed_shell.tab_id);
    fixture
        .service
        .forget_utility_command(&completed_shell.tab_id);

    let (_delivery, notices) = bind_owner_notice_channel(
        &restored_fixture,
        &owner,
        "completed-session",
        "completed-nonce",
    );
    let bootstrap_calls = AtomicUsize::new(0);
    restore_with(
        &restored_fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, _command| {
            bootstrap_calls.fetch_add(1, Ordering::SeqCst);
            unreachable!("completed and uncertain commands must never replay");
        },
    );

    assert_eq!(bootstrap_calls.load(Ordering::SeqCst), 0);
    let notice = notices.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(notice.contains("human-followup"));
    assert!(notice.contains("already_completed"));
    assert!(notices.try_recv().is_err());
    let _ = restored_fixture
        .service
        .cancel_utility_timeout(&completed_shell.tab_id);
}

#[test]
fn failed_claim_persist_refuses_write_and_reports_honestly() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let workspace = mux.find_workspace_for_tab(&owner).unwrap();
    let shell_id = mux.create_tab(&workspace).unwrap();
    let tab = mux.get_tab_mut(&shell_id).unwrap();
    tab.restored_from_snapshot = true;
    tab.close_restore = Some(CloseRestoreTabState {
        utility_owner_tab_id: Some(owner.clone()),
        lost_command_resume: Some(LostCommandResume {
            attempt_id: "util_resume_persist_fail".into(),
            status: LostCommandResumeStatus::Running,
        }),
        command: Some("job-a".into()),
        stopped: true,
        ..Default::default()
    });
    let fixture = ServiceFixture::new(mux);
    let (_delivery, notices) = bind_owner_notice_channel(
        &fixture,
        &owner,
        "persist-fail-session",
        "persist-fail-nonce",
    );

    restore_with(
        &fixture.service,
        &|_| Err("storage unavailable".into()),
        &|_svc, _claim, _tab_id, _command| {
            panic!("failed claim persistence must prevent any PTY write");
        },
    );

    let report = notices.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(report.contains("util_resume_persist_fail"));
    assert!(report.contains("failed before write"));
    assert!(report.contains("storage unavailable"));
}

#[test]
fn submit_unconfirmed_reissue_reports_uncertainty_without_replay() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let workspace = mux.find_workspace_for_tab(&owner).unwrap();
    let shell_id = mux.create_tab(&workspace).unwrap();
    let tab = mux.get_tab_mut(&shell_id).unwrap();
    tab.restored_from_snapshot = true;
    tab.close_restore = Some(CloseRestoreTabState {
        utility_owner_tab_id: Some(owner.clone()),
        lost_command_resume: Some(LostCommandResume {
            attempt_id: "util_resume_unconfirmed".into(),
            status: LostCommandResumeStatus::Running,
        }),
        command: Some("job-b".into()),
        stopped: true,
        ..Default::default()
    });
    let fixture = ServiceFixture::new(mux);
    let (_delivery, notices) = bind_owner_notice_channel(
        &fixture,
        &owner,
        "unconfirmed-session",
        "unconfirmed-nonce",
    );

    let writes = AtomicUsize::new(0);
    restore_with(
        &fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, command| {
            writes.fetch_add(1, Ordering::SeqCst);
            ShellCommandSubmission::attempt("fresh-unconfirmed-pty", |queued| {
                queued.set(command.len());
                Err("start evidence timed out".into())
            })
        },
    );

    assert_eq!(writes.load(Ordering::SeqCst), 1);
    let report = notices.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(report.contains("util_resume_unconfirmed"));
    assert!(report.contains("submit_unconfirmed"));
    assert!(report.contains("not replayed"));
    assert!(report.contains("start evidence timed out"));

    restore_with(
        &fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, _tab_id, _command| panic!("unconfirmed reissue must never replay"),
    );
    assert_eq!(writes.load(Ordering::SeqCst), 1);
}

#[test]
fn manual_rerun_and_daemon_restore_race_executes_at_most_once() {
    let (mut mux, owner) = MultiplexerState::new();
    mux.get_tab_mut(&owner).unwrap().agent_type = Some("fixture-provider".into());
    let workspace = mux.find_workspace_for_tab(&owner).unwrap();
    let manual_wins = mux.create_tab(&workspace).unwrap();
    let daemon_wins = mux.create_tab(&workspace).unwrap();
    for (tab_id, attempt_id) in [
        (&manual_wins, "util_resume_manual_first"),
        (&daemon_wins, "util_resume_daemon_first"),
    ] {
        let tab = mux.get_tab_mut(tab_id).unwrap();
        tab.restored_from_snapshot = true;
        tab.close_restore = Some(CloseRestoreTabState {
            utility_owner_tab_id: Some(owner.clone()),
            lost_command_resume: Some(LostCommandResume {
                attempt_id: attempt_id.into(),
                status: LostCommandResumeStatus::Running,
            }),
            command: Some("bash build.sh release-train".into()),
            stopped: true,
            ..Default::default()
        });
    }
    let fixture = ServiceFixture::new(mux);

    {
        let mut mux = fixture.service.mux.write();
        let claimed = mux
            .get_tab_mut(&manual_wins)
            .unwrap()
            .close_restore
            .as_mut()
            .unwrap()
            .claim_rerun()
            .unwrap();
        assert_eq!(claimed.as_deref(), Some("bash build.sh release-train"));
    }

    let bootstrapped = Mutex::new(Vec::<String>::new());
    restore_with(
        &fixture.service,
        &|_| Ok(()),
        &|_svc, _claim, tab_id, command| {
            bootstrapped.lock().push(tab_id.to_string());
            ShellCommandSubmission::attempt("fresh-race-pty", |queued| {
                queued.set(command.len());
                Ok(())
            })
        },
    );

    assert_eq!(bootstrapped.lock().as_slice(), &[daemon_wins.clone()]);
    assert!(fixture
        .service
        .mux
        .write()
        .get_tab_mut(&daemon_wins)
        .unwrap()
        .close_restore
        .as_mut()
        .unwrap()
        .claim_rerun()
        .is_err());
}
