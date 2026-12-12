use super::*;

#[test]
fn each_command_start_resets_the_deadline() {
    let mut model = DeadlineModel::default();
    model.set_timeout(Some(1_800_000)).unwrap();
    model.command_started(1_000).unwrap();
    assert!(!model.expired(1_800_999));
    assert!(model.expired(1_801_000));
    model.command_finished();
    model.command_started(2_000_000).unwrap();
    assert_eq!(model.deadline_ms, Some(3_800_000));
    assert!(!model.expired(3_799_999));
    assert!(model.expired(3_800_000));
    assert_eq!(elapsed_seconds(2_000_000, 3_800_000), 1800.0);
}

#[test]
fn idle_has_no_deadline_even_after_previous_commands() {
    let mut model = DeadlineModel::default();
    model.set_timeout(Some(30)).unwrap();
    assert!(!model.expired(u64::MAX));
    model.command_started(100).unwrap();
    model.command_finished();
    assert_eq!(model.started_ms, None);
    assert_eq!(model.deadline_ms, None);
    assert!(!model.expired(u64::MAX));
}

#[test]
fn timeout_changes_apply_to_current_start_and_future_commands() {
    let mut model = DeadlineModel::default();
    model.set_timeout(Some(30)).unwrap();
    model.command_started(100).unwrap();
    model.set_timeout(Some(60)).unwrap();
    assert!(!model.expired(130));
    assert!(model.expired(160));
    model.set_timeout(Some(20)).unwrap();
    assert!(model.expired(130));
    model.command_finished();
    model.command_started(1_000).unwrap();
    assert_eq!(model.deadline_ms, Some(1_020));
}

#[test]
fn none_disables_current_and_future_deadlines() {
    let mut model = DeadlineModel::default();
    model.set_timeout(Some(30)).unwrap();
    model.command_started(100).unwrap();
    model.set_timeout(None).unwrap();
    assert!(!model.expired(u64::MAX));
    model.command_finished();
    model.command_started(1_000).unwrap();
    assert!(!model.expired(u64::MAX));
    model.set_timeout(Some(50)).unwrap();
    assert_eq!(model.deadline_ms, Some(1_050));
}

#[test]
fn timeout_duration_is_bounded_and_explicit() {
    assert_eq!(parse_timeout("30s"), Ok(Some(30_000)));
    assert_eq!(parse_timeout("60m"), Ok(Some(3_600_000)));
    assert_eq!(parse_timeout("1h"), Ok(Some(3_600_000)));
    assert_eq!(parse_timeout("none"), Ok(None));
    for invalid in ["0s", "30", "-1s", "18446744073709551615h", "366d"] {
        assert!(parse_timeout(invalid).is_err());
    }
    assert!(deadline_from_start(u64::MAX, 1).is_err());
}

fn eligible_restore_input() -> LostCommandRestoreInput<'static> {
    LostCommandRestoreInput {
        is_utility_shell: true,
        hidden: false,
        protected: false,
        frozen: false,
        agent_booting: false,
        restored_from_snapshot: true,
        write_locked: false,
        cwd_valid: true,
        from_close_history: false,
        utility_command_pending: false,
        shell_activity: ShellActivity::Unknown,
        shell_has_exit_code: false,
        saved_command: Some("bash build.sh release-train"),
        command_valid: true,
        opt_in_attempt_id: Some("util_resume_attempt1"),
        opt_in_status: Some(LostCommandResumeStatus::Running),
        opt_in_timeout_bound: true,
        deadline_evidence: DeadlineEvidence::Running {
            attempt_id: Some("util_resume_attempt1"),
            has_timeout_bound: true,
        },
        durable_resume: DurableResumeEvidenceState::Present {
            attempt_id: "util_resume_attempt1",
            status: LostCommandResumeStatus::Running,
            timeout_bound: true,
        },
    }
}

fn eligible_untimed_restore_input() -> LostCommandRestoreInput<'static> {
    LostCommandRestoreInput {
        opt_in_timeout_bound: false,
        deadline_evidence: DeadlineEvidence::Missing,
        durable_resume: DurableResumeEvidenceState::Present {
            attempt_id: "util_resume_attempt1",
            status: LostCommandResumeStatus::Running,
            timeout_bound: false,
        },
        ..eligible_restore_input()
    }
}

#[test]
fn opt_in_running_lost_command_reissues_once_and_non_opt_in_skips() {
    assert_eq!(
        decide_lost_command_restore(&eligible_restore_input()),
        LostCommandRestoreDecision::Reissue {
            command: "bash build.sh release-train".into(),
            attempt_id: "util_resume_attempt1".into(),
        }
    );
    assert_eq!(
        decide_lost_command_restore(&eligible_untimed_restore_input()),
        LostCommandRestoreDecision::Reissue {
            command: "bash build.sh release-train".into(),
            attempt_id: "util_resume_attempt1".into(),
        }
    );

    let non_opt_in = LostCommandRestoreInput {
        opt_in_attempt_id: None,
        opt_in_status: None,
        opt_in_timeout_bound: false,
        durable_resume: DurableResumeEvidenceState::Missing,
        ..eligible_restore_input()
    };
    assert_eq!(
        decide_lost_command_restore(&non_opt_in),
        LostCommandRestoreDecision::Skip(LostCommandSkipReason::NotOptedIn)
    );

    let already_reissued = LostCommandRestoreInput {
        opt_in_status: Some(LostCommandResumeStatus::Reissued),
        ..eligible_restore_input()
    };
    assert_eq!(
        decide_lost_command_restore(&already_reissued),
        LostCommandRestoreDecision::Skip(LostCommandSkipReason::AlreadyReissued)
    );

    let completed = LostCommandRestoreInput {
        opt_in_status: Some(LostCommandResumeStatus::Completed),
        ..eligible_restore_input()
    };
    assert_eq!(
        decide_lost_command_restore(&completed),
        LostCommandRestoreDecision::Skip(LostCommandSkipReason::AlreadyCompleted)
    );
}

#[test]
fn stale_running_snapshot_never_replays_when_durable_or_deadline_evidence_contradicts() {
    let cases = [
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Idle,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::AlreadyCompleted,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Running {
                    attempt_id: None,
                    has_timeout_bound: true,
                },
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineAttemptMismatch,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Running {
                    attempt_id: Some("util_resume_other"),
                    has_timeout_bound: true,
                },
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineAttemptMismatch,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Corrupt,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineStateCorrupt,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Unreadable,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineStateUnreadable,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Missing,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineMissing,
        ),
        (
            LostCommandRestoreInput {
                opt_in_timeout_bound: false,
                deadline_evidence: DeadlineEvidence::Missing,
                durable_resume: DurableResumeEvidenceState::Present {
                    attempt_id: "util_resume_attempt1",
                    status: LostCommandResumeStatus::Running,
                    timeout_bound: true,
                },
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineMissing,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Running {
                    attempt_id: Some("util_resume_attempt1"),
                    has_timeout_bound: false,
                },
                ..eligible_restore_input()
            },
            LostCommandSkipReason::DeadlineMissing,
        ),
        (
            LostCommandRestoreInput {
                durable_resume: DurableResumeEvidenceState::Present {
                    attempt_id: "util_resume_attempt1",
                    status: LostCommandResumeStatus::Completed,
                    timeout_bound: false,
                },
                ..eligible_untimed_restore_input()
            },
            LostCommandSkipReason::AlreadyCompleted,
        ),
        (
            LostCommandRestoreInput {
                durable_resume: DurableResumeEvidenceState::Present {
                    attempt_id: "util_resume_attempt1",
                    status: LostCommandResumeStatus::Reissued,
                    timeout_bound: false,
                },
                ..eligible_untimed_restore_input()
            },
            LostCommandSkipReason::AlreadyReissued,
        ),
        (
            LostCommandRestoreInput {
                durable_resume: DurableResumeEvidenceState::Missing,
                ..eligible_untimed_restore_input()
            },
            LostCommandSkipReason::CommandNotConfirmedRunning,
        ),
        (
            LostCommandRestoreInput {
                durable_resume: DurableResumeEvidenceState::Unreadable,
                ..eligible_untimed_restore_input()
            },
            LostCommandSkipReason::ResumeEvidenceUnreadable,
        ),
        (
            LostCommandRestoreInput {
                durable_resume: DurableResumeEvidenceState::Present {
                    attempt_id: "util_resume_other",
                    status: LostCommandResumeStatus::Running,
                    timeout_bound: false,
                },
                ..eligible_untimed_restore_input()
            },
            LostCommandSkipReason::ResumeAttemptMismatch,
        ),
        (
            LostCommandRestoreInput {
                deadline_evidence: DeadlineEvidence::Unreadable,
                ..eligible_untimed_restore_input()
            },
            LostCommandSkipReason::DeadlineStateUnreadable,
        ),
    ];

    for (input, expected) in cases {
        assert_eq!(
            decide_lost_command_restore(&input),
            LostCommandRestoreDecision::Skip(expected)
        );
    }
}

#[test]
fn uncertain_pending_start_never_replays_without_exact_durable_running_proof() {
    let uncertain = LostCommandRestoreInput {
        opt_in_status: Some(LostCommandResumeStatus::PendingStart),
        deadline_evidence: DeadlineEvidence::Missing,
        durable_resume: DurableResumeEvidenceState::Missing,
        ..eligible_restore_input()
    };
    assert_eq!(
        decide_lost_command_restore(&uncertain),
        LostCommandRestoreDecision::Skip(LostCommandSkipReason::CommandNotConfirmedRunning)
    );

    let proven_timed_crash = LostCommandRestoreInput {
        opt_in_status: Some(LostCommandResumeStatus::PendingStart),
        ..eligible_restore_input()
    };
    assert_eq!(
        decide_lost_command_restore(&proven_timed_crash),
        LostCommandRestoreDecision::Reissue {
            command: "bash build.sh release-train".into(),
            attempt_id: "util_resume_attempt1".into(),
        }
    );

    let proven_untimed_crash = LostCommandRestoreInput {
        opt_in_status: Some(LostCommandResumeStatus::PendingStart),
        ..eligible_untimed_restore_input()
    };
    assert_eq!(
        decide_lost_command_restore(&proven_untimed_crash),
        LostCommandRestoreDecision::Reissue {
            command: "bash build.sh release-train".into(),
            attempt_id: "util_resume_attempt1".into(),
        }
    );
}

#[test]
fn authority_shell_state_and_command_guards_block_unsafe_restore() {
    let cases = [
        (
            LostCommandRestoreInput {
                is_utility_shell: false,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::NotUtilityShell,
        ),
        (
            LostCommandRestoreInput {
                hidden: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::NotUtilityShell,
        ),
        (
            LostCommandRestoreInput {
                protected: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::NotUtilityShell,
        ),
        (
            LostCommandRestoreInput {
                frozen: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::NotUtilityShell,
        ),
        (
            LostCommandRestoreInput {
                agent_booting: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::NotUtilityShell,
        ),
        (
            LostCommandRestoreInput {
                restored_from_snapshot: false,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::NotRestoredFromSnapshot,
        ),
        (
            LostCommandRestoreInput {
                from_close_history: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::FromCloseHistory,
        ),
        (
            LostCommandRestoreInput {
                write_locked: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::WriteLocked,
        ),
        (
            LostCommandRestoreInput {
                cwd_valid: false,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::InvalidCwd,
        ),
        (
            LostCommandRestoreInput {
                utility_command_pending: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::ShellAlreadyActive,
        ),
        (
            LostCommandRestoreInput {
                shell_activity: ShellActivity::Running,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::ShellAlreadyActive,
        ),
        (
            LostCommandRestoreInput {
                shell_has_exit_code: true,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::ShellAlreadyActive,
        ),
        (
            LostCommandRestoreInput {
                saved_command: None,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::MissingOrInvalidCommand,
        ),
        (
            LostCommandRestoreInput {
                command_valid: false,
                ..eligible_restore_input()
            },
            LostCommandSkipReason::MissingOrInvalidCommand,
        ),
    ];

    for (input, expected) in cases {
        assert_eq!(
            decide_lost_command_restore(&input),
            LostCommandRestoreDecision::Skip(expected)
        );
    }
}

#[test]
fn lost_command_report_records_non_opt_in_reissue_uncertainty_and_refusal_honestly() {
    assert_eq!(
        format_lost_command_report(
            "tab-1",
            Some("bash build.sh release-train"),
            LostCommandReissueReport::NotOptedIn,
        ),
        "Shell tab-1 running command lost during daemon restart; command: bash build.sh release-train"
    );

    let reissued = format_lost_command_report(
        "tab-1",
        Some("bash build.sh release-train"),
        LostCommandReissueReport::Reissued {
            attempt_id: "util_resume_1",
            pty_id: "pty-fresh",
        },
    );
    assert!(reissued.contains("util_resume_1"));
    assert!(reissued.contains("re-issued once to fresh shell"));
    assert!(reissued.contains("pty: pty-fresh"));
    assert!(reissued.contains("status: submitted"));

    let unconfirmed = format_lost_command_report(
        "tab-1",
        Some("bash build.sh release-train"),
        LostCommandReissueReport::SubmitUnconfirmed {
            attempt_id: "util_resume_1",
            pty_id: "pty-fresh",
            detail: Some("start marker timed out"),
        },
    );
    assert!(unconfirmed.contains("submit_unconfirmed"));
    assert!(unconfirmed.contains("not replayed"));
    assert!(unconfirmed.contains("start marker timed out"));

    let failed = format_lost_command_report(
        "tab-1",
        Some("bash build.sh release-train"),
        LostCommandReissueReport::Failed {
            attempt_id: "util_resume_1",
            reason: "storage unavailable",
        },
    );
    assert!(failed.contains("failed before write"));
    assert!(failed.contains("storage unavailable"));

    let skipped = format_lost_command_report(
        "tab-1",
        Some("bash build.sh release-train"),
        LostCommandReissueReport::Skipped {
            attempt_id: "util_resume_1",
            reason: LostCommandSkipReason::AlreadyReissued,
        },
    );
    assert!(skipped.contains("already_reissued"));
}

#[test]
fn delayed_running_writer_cannot_overwrite_completed_reissued_or_replacement_attempt() {
    let running_req = ResumeEvidenceWriteRequest {
        attempt_id: "util_resume_a",
        status: LostCommandResumeStatus::Running,
        timeout_bound: false,
    };

    // Delayed Running after live Completed -> SkipStale.
    assert_eq!(
        decide_resume_evidence_write(
            &running_req,
            Some(&LiveResumeState {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Completed,
                timeout_bound: false,
            }),
            &DurableResumeEvidenceState::Present {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Completed,
                timeout_bound: false,
            },
        ),
        ResumeEvidenceWritePlan::SkipStale
    );

    // Delayed Running after live Reissued -> SkipStale.
    assert_eq!(
        decide_resume_evidence_write(
            &running_req,
            Some(&LiveResumeState {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Reissued,
                timeout_bound: false,
            }),
            &DurableResumeEvidenceState::Present {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Reissued,
                timeout_bound: false,
            },
        ),
        ResumeEvidenceWritePlan::SkipStale
    );

    // Delayed Running after slot reuse with replacement attempt -> SkipStale.
    assert_eq!(
        decide_resume_evidence_write(
            &running_req,
            Some(&LiveResumeState {
                attempt_id: "util_resume_b",
                status: LostCommandResumeStatus::Running,
                timeout_bound: true,
            }),
            &DurableResumeEvidenceState::Present {
                attempt_id: "util_resume_b",
                status: LostCommandResumeStatus::Running,
                timeout_bound: true,
            },
        ),
        ResumeEvidenceWritePlan::SkipStale
    );

    // Delayed Running after tab close or non-opt-in reuse -> SkipStale.
    assert_eq!(
        decide_resume_evidence_write(
            &running_req,
            None,
            &DurableResumeEvidenceState::Missing,
        ),
        ResumeEvidenceWritePlan::SkipStale
    );

    // Delayed Running with stale timeout_bound=false uses live timeout_bound=true.
    assert_eq!(
        decide_resume_evidence_write(
            &running_req,
            Some(&LiveResumeState {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Running,
                timeout_bound: true,
            }),
            &DurableResumeEvidenceState::Missing,
        ),
        ResumeEvidenceWritePlan::Write {
            status: LostCommandResumeStatus::Running,
            timeout_bound: true,
        }
    );

    // Already current on disk -> AlreadyPersisted (no redundant downgrade).
    assert_eq!(
        decide_resume_evidence_write(
            &running_req,
            Some(&LiveResumeState {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Running,
                timeout_bound: true,
            }),
            &DurableResumeEvidenceState::Present {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Running,
                timeout_bound: true,
            },
        ),
        ResumeEvidenceWritePlan::AlreadyPersisted
    );

    // Completed after tab close still removes stale Running record for the same attempt.
    let completed_req = ResumeEvidenceWriteRequest {
        attempt_id: "util_resume_a",
        status: LostCommandResumeStatus::Completed,
        timeout_bound: false,
    };
    assert_eq!(
        decide_resume_evidence_write(
            &completed_req,
            None,
            &DurableResumeEvidenceState::Present {
                attempt_id: "util_resume_a",
                status: LostCommandResumeStatus::Running,
                timeout_bound: false,
            },
        ),
        ResumeEvidenceWritePlan::RemoveStale
    );

    // Delayed remove keeps live running attempt but cleans stale previous occupant.
    assert!(!decide_resume_evidence_remove(
        Some(&LiveResumeState {
            attempt_id: "util_resume_b",
            status: LostCommandResumeStatus::Running,
            timeout_bound: true,
        }),
        &DurableResumeEvidenceState::Present {
            attempt_id: "util_resume_b",
            status: LostCommandResumeStatus::Running,
            timeout_bound: true,
        },
    ));
    assert!(decide_resume_evidence_remove(
        Some(&LiveResumeState {
            attempt_id: "util_resume_b",
            status: LostCommandResumeStatus::Running,
            timeout_bound: true,
        }),
        &DurableResumeEvidenceState::Present {
            attempt_id: "util_resume_a",
            status: LostCommandResumeStatus::Running,
            timeout_bound: false,
        },
    ));
    assert!(decide_resume_evidence_remove(
        Some(&LiveResumeState {
            attempt_id: "util_resume_b",
            status: LostCommandResumeStatus::PendingStart,
            timeout_bound: false,
        }),
        &DurableResumeEvidenceState::Present {
            attempt_id: "util_resume_a",
            status: LostCommandResumeStatus::Running,
            timeout_bound: false,
        },
    ));
}
