use crate::multiplexer::types::{LostCommandResumeStatus, ShellActivity, Tab};

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct DeadlineModel {
    pub(crate) duration_ms: Option<u64>,
    pub(crate) started_ms: Option<u64>,
    pub(crate) deadline_ms: Option<u64>,
}

impl DeadlineModel {
    pub(crate) fn set_timeout(&mut self, duration_ms: Option<u64>) -> Result<(), String> {
        self.deadline_ms = self
            .started_ms
            .zip(duration_ms)
            .map(|(start, duration)| deadline_from_start(start, duration))
            .transpose()?;
        self.duration_ms = duration_ms;
        Ok(())
    }

    pub(crate) fn command_started(&mut self, now_ms: u64) -> Result<(), String> {
        self.deadline_ms = self
            .duration_ms
            .map(|duration| deadline_from_start(now_ms, duration))
            .transpose()?;
        self.started_ms = Some(now_ms);
        Ok(())
    }

    pub(crate) fn command_finished(&mut self) {
        self.started_ms = None;
        self.deadline_ms = None;
    }

    pub(crate) fn expired(&self, now_ms: u64) -> bool {
        self.deadline_ms.is_some_and(|deadline| now_ms >= deadline)
    }
}

pub fn parse_timeout(value: &str) -> Result<Option<u64>, String> {
    if value == "none" {
        return Ok(None);
    }
    let (number, multiplier) = match value.as_bytes().last() {
        Some(b's') => (&value[..value.len() - 1], 1_000),
        Some(b'm') => (&value[..value.len() - 1], 60_000),
        Some(b'h') => (&value[..value.len() - 1], 3_600_000),
        _ => return Err("timeout requires a positive duration with s, m or h, or none".into()),
    };
    number
        .parse::<u64>()
        .ok()
        .and_then(|number| number.checked_mul(multiplier))
        .filter(|ms| *ms > 0 && *ms <= 365 * 24 * 3_600_000)
        .map(Some)
        .ok_or_else(|| "timeout must be positive and at most 365 days".into())
}

pub(crate) fn deadline_from_start(started_ms: u64, duration_ms: u64) -> Result<u64, String> {
    started_ms
        .checked_add(duration_ms)
        .ok_or_else(|| "deadline overflow".into())
}

pub(crate) fn elapsed_seconds(started_ms: u64, now_ms: u64) -> f64 {
    now_ms.saturating_sub(started_ms) as f64 / 1000.0
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct DurableResumeEvidence {
    pub(crate) tab_id: String,
    pub(crate) attempt_id: String,
    pub(crate) status: LostCommandResumeStatus,
    pub(crate) timeout_bound: bool,
}

pub(crate) enum LoadedResumeEvidence {
    Missing,
    Unreadable,
    Present(DurableResumeEvidence),
}

impl LoadedResumeEvidence {
    pub(crate) fn as_state(&self) -> DurableResumeEvidenceState<'_> {
        match self {
            Self::Missing => DurableResumeEvidenceState::Missing,
            Self::Unreadable => DurableResumeEvidenceState::Unreadable,
            Self::Present(record) => DurableResumeEvidenceState::Present {
                attempt_id: &record.attempt_id,
                status: record.status,
                timeout_bound: record.timeout_bound,
            },
        }
    }

    pub(crate) fn requires_timeout(&self) -> bool {
        matches!(
            self,
            Self::Present(DurableResumeEvidence {
                timeout_bound: true,
                ..
            })
        )
    }

    pub(crate) fn is_running_attempt(&self, attempt_id: &str) -> bool {
        matches!(
            self,
            Self::Present(DurableResumeEvidence {
                attempt_id: durable_attempt,
                status: LostCommandResumeStatus::Running,
                ..
            }) if durable_attempt == attempt_id
        )
    }
}

#[derive(Clone)]
pub(crate) enum OwnedDeadlineEvidence {
    Missing,
    Unreadable,
    Corrupt,
    Idle,
    Running {
        attempt_id: Option<String>,
        has_timeout_bound: bool,
    },
}

impl OwnedDeadlineEvidence {
    pub(crate) fn as_ref(&self) -> DeadlineEvidence<'_> {
        match self {
            Self::Missing => DeadlineEvidence::Missing,
            Self::Unreadable => DeadlineEvidence::Unreadable,
            Self::Corrupt => DeadlineEvidence::Corrupt,
            Self::Idle => DeadlineEvidence::Idle,
            Self::Running {
                attempt_id,
                has_timeout_bound,
            } => DeadlineEvidence::Running {
                attempt_id: attempt_id.as_deref(),
                has_timeout_bound: *has_timeout_bound,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DeadlineEvidence<'a> {
    Missing,
    Unreadable,
    Corrupt,
    Idle,
    Running {
        attempt_id: Option<&'a str>,
        has_timeout_bound: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DurableResumeEvidenceState<'a> {
    Missing,
    Unreadable,
    Present {
        attempt_id: &'a str,
        status: LostCommandResumeStatus,
        timeout_bound: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LostCommandRestoreInput<'a> {
    pub(crate) is_utility_shell: bool,
    pub(crate) hidden: bool,
    pub(crate) protected: bool,
    pub(crate) frozen: bool,
    pub(crate) agent_booting: bool,
    pub(crate) restored_from_snapshot: bool,
    pub(crate) write_locked: bool,
    pub(crate) cwd_valid: bool,
    pub(crate) from_close_history: bool,
    pub(crate) utility_command_pending: bool,
    pub(crate) shell_activity: ShellActivity,
    pub(crate) shell_has_exit_code: bool,
    pub(crate) saved_command: Option<&'a str>,
    pub(crate) command_valid: bool,
    pub(crate) opt_in_attempt_id: Option<&'a str>,
    pub(crate) opt_in_status: Option<LostCommandResumeStatus>,
    pub(crate) opt_in_timeout_bound: bool,
    pub(crate) deadline_evidence: DeadlineEvidence<'a>,
    pub(crate) durable_resume: DurableResumeEvidenceState<'a>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LostCommandSkipReason {
    NotOptedIn,
    NotUtilityShell,
    NotRestoredFromSnapshot,
    FromCloseHistory,
    WriteLocked,
    InvalidCwd,
    ShellAlreadyActive,
    AlreadyReissued,
    AlreadyCompleted,
    CommandNotConfirmedRunning,
    ResumeEvidenceUnreadable,
    ResumeAttemptMismatch,
    DeadlineStateUnreadable,
    DeadlineStateCorrupt,
    DeadlineMissing,
    DeadlineAttemptMismatch,
    MissingOrInvalidCommand,
}

impl LostCommandSkipReason {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::NotOptedIn => "not_opted_in",
            Self::NotUtilityShell => "not_utility_shell",
            Self::NotRestoredFromSnapshot => "not_restored_from_snapshot",
            Self::FromCloseHistory => "from_close_history",
            Self::WriteLocked => "write_locked",
            Self::InvalidCwd => "invalid_cwd",
            Self::ShellAlreadyActive => "shell_already_active",
            Self::AlreadyReissued => "already_reissued",
            Self::AlreadyCompleted => "already_completed",
            Self::CommandNotConfirmedRunning => "command_not_confirmed_running",
            Self::ResumeEvidenceUnreadable => "resume_evidence_unreadable",
            Self::ResumeAttemptMismatch => "resume_attempt_mismatch",
            Self::DeadlineStateUnreadable => "deadline_state_unreadable",
            Self::DeadlineStateCorrupt => "deadline_state_corrupt",
            Self::DeadlineMissing => "deadline_missing",
            Self::DeadlineAttemptMismatch => "deadline_attempt_mismatch",
            Self::MissingOrInvalidCommand => "missing_or_invalid_command",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LostCommandRestoreDecision {
    Reissue {
        command: String,
        attempt_id: String,
    },
    Skip(LostCommandSkipReason),
}

pub(crate) fn restore_input_for_tab<'a>(
    tab: &'a Tab,
    write_locked: bool,
    cwd_valid: bool,
    deadline_evidence: DeadlineEvidence<'a>,
    durable_resume: DurableResumeEvidenceState<'a>,
) -> LostCommandRestoreInput<'a> {
    let restore = tab.close_restore.as_ref();
    let saved_command = restore.and_then(|state| state.command.as_deref());
    let command_valid = saved_command
        .is_some_and(|command| codeterm_wire::shell_command::validate(command).is_ok());
    let opt_in = restore.and_then(|state| state.lost_command_resume.as_ref());
    LostCommandRestoreInput {
        is_utility_shell: tab.is_utility_shell(),
        hidden: tab.hidden,
        protected: tab.protected,
        frozen: tab.frozen,
        agent_booting: tab.agent_booting,
        restored_from_snapshot: tab.restored_from_snapshot,
        write_locked,
        cwd_valid,
        from_close_history: restore.and_then(|state| state.record_id.as_ref()).is_some(),
        utility_command_pending: tab.utility_command_pending,
        shell_activity: tab.shell_command_state.activity,
        shell_has_exit_code: tab.shell_command_state.last_exit_code.is_some(),
        saved_command,
        command_valid,
        opt_in_attempt_id: opt_in.map(|resume| resume.attempt_id.as_str()),
        opt_in_status: opt_in.map(|resume| resume.status),
        opt_in_timeout_bound: opt_in.is_some_and(|resume| resume.timeout_bound),
        deadline_evidence,
        durable_resume,
    }
}

pub(crate) fn decide_lost_command_restore(
    input: &LostCommandRestoreInput<'_>,
) -> LostCommandRestoreDecision {
    let (Some(attempt_id), Some(status)) = (
        input.opt_in_attempt_id.filter(|id| !id.is_empty()),
        input.opt_in_status,
    ) else {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::NotOptedIn);
    };
    match status {
        LostCommandResumeStatus::Reissued => {
            return LostCommandRestoreDecision::Skip(LostCommandSkipReason::AlreadyReissued);
        }
        LostCommandResumeStatus::Completed => {
            return LostCommandRestoreDecision::Skip(LostCommandSkipReason::AlreadyCompleted);
        }
        LostCommandResumeStatus::PendingStart | LostCommandResumeStatus::Running => {}
    }
    let durable_timeout_bound = match input.durable_resume {
        DurableResumeEvidenceState::Unreadable => {
            return LostCommandRestoreDecision::Skip(
                LostCommandSkipReason::ResumeEvidenceUnreadable,
            );
        }
        DurableResumeEvidenceState::Missing => {
            return LostCommandRestoreDecision::Skip(
                LostCommandSkipReason::CommandNotConfirmedRunning,
            );
        }
        DurableResumeEvidenceState::Present {
            attempt_id: durable_attempt,
            status: durable_status,
            timeout_bound,
        } => {
            if durable_attempt != attempt_id {
                return LostCommandRestoreDecision::Skip(
                    LostCommandSkipReason::ResumeAttemptMismatch,
                );
            }
            match durable_status {
                LostCommandResumeStatus::Reissued => {
                    return LostCommandRestoreDecision::Skip(
                        LostCommandSkipReason::AlreadyReissued,
                    );
                }
                LostCommandResumeStatus::Completed => {
                    return LostCommandRestoreDecision::Skip(
                        LostCommandSkipReason::AlreadyCompleted,
                    );
                }
                LostCommandResumeStatus::PendingStart => {
                    return LostCommandRestoreDecision::Skip(
                        LostCommandSkipReason::CommandNotConfirmedRunning,
                    );
                }
                LostCommandResumeStatus::Running => timeout_bound,
            }
        }
    };
    let requires_timeout = input.opt_in_timeout_bound || durable_timeout_bound;
    match input.deadline_evidence {
        DeadlineEvidence::Unreadable => {
            return LostCommandRestoreDecision::Skip(
                LostCommandSkipReason::DeadlineStateUnreadable,
            );
        }
        DeadlineEvidence::Corrupt => {
            return LostCommandRestoreDecision::Skip(LostCommandSkipReason::DeadlineStateCorrupt);
        }
        DeadlineEvidence::Idle => {
            // A cleared deadline overrides any stale Running desk snapshot.
            return LostCommandRestoreDecision::Skip(LostCommandSkipReason::AlreadyCompleted);
        }
        DeadlineEvidence::Missing => {
            if requires_timeout {
                return LostCommandRestoreDecision::Skip(LostCommandSkipReason::DeadlineMissing);
            }
        }
        DeadlineEvidence::Running {
            attempt_id: deadline_attempt,
            has_timeout_bound,
        } => {
            if deadline_attempt != Some(attempt_id) {
                return LostCommandRestoreDecision::Skip(
                    LostCommandSkipReason::DeadlineAttemptMismatch,
                );
            }
            if requires_timeout && !has_timeout_bound {
                return LostCommandRestoreDecision::Skip(LostCommandSkipReason::DeadlineMissing);
            }
        }
    }
    if !input.is_utility_shell
        || input.hidden
        || input.protected
        || input.frozen
        || input.agent_booting
    {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::NotUtilityShell);
    }
    if !input.restored_from_snapshot {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::NotRestoredFromSnapshot);
    }
    if input.from_close_history {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::FromCloseHistory);
    }
    if input.write_locked {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::WriteLocked);
    }
    if !input.cwd_valid {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::InvalidCwd);
    }
    if input.utility_command_pending
        || input.shell_activity == ShellActivity::Running
        || input.shell_has_exit_code
    {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::ShellAlreadyActive);
    }
    let Some(command) = input
        .saved_command
        .filter(|command| !command.is_empty() && input.command_valid)
    else {
        return LostCommandRestoreDecision::Skip(LostCommandSkipReason::MissingOrInvalidCommand);
    };
    LostCommandRestoreDecision::Reissue {
        command: command.to_string(),
        attempt_id: attempt_id.to_string(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LostCommandReissueReport<'a> {
    NotOptedIn,
    Skipped {
        attempt_id: &'a str,
        reason: LostCommandSkipReason,
    },
    Reissued {
        attempt_id: &'a str,
        pty_id: &'a str,
    },
    SubmitUnconfirmed {
        attempt_id: &'a str,
        pty_id: &'a str,
        detail: Option<&'a str>,
    },
    Failed {
        attempt_id: &'a str,
        reason: &'a str,
    },
}

pub(crate) fn format_lost_command_report(
    tab_id: &str,
    command: Option<&str>,
    reissue: LostCommandReissueReport<'_>,
) -> String {
    let command = command.unwrap_or("unknown");
    let base =
        format!("Shell {tab_id} running command lost during daemon restart; command: {command}");
    match reissue {
        LostCommandReissueReport::NotOptedIn => base,
        LostCommandReissueReport::Skipped { attempt_id, reason } => format!(
            "{base}; opt-in resume attempt {attempt_id} not re-issued ({})",
            reason.as_str()
        ),
        LostCommandReissueReport::Reissued { attempt_id, pty_id } => format!(
            "{base}; opt-in resume attempt {attempt_id} re-issued once to fresh shell (pty: {pty_id}, status: submitted)"
        ),
        LostCommandReissueReport::SubmitUnconfirmed {
            attempt_id,
            pty_id,
            detail,
        } => match detail {
            Some(detail) if !detail.is_empty() => format!(
                "{base}; opt-in resume attempt {attempt_id} written to fresh shell (pty: {pty_id}, status: submit_unconfirmed, not replayed; {detail})"
            ),
            _ => format!(
                "{base}; opt-in resume attempt {attempt_id} written to fresh shell (pty: {pty_id}, status: submit_unconfirmed, not replayed)"
            ),
        },
        LostCommandReissueReport::Failed { attempt_id, reason } => format!(
            "{base}; opt-in resume attempt {attempt_id} failed before write (not re-issued; {reason})"
        ),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResumeEvidenceWriteRequest<'a> {
    pub(crate) attempt_id: &'a str,
    pub(crate) status: LostCommandResumeStatus,
    pub(crate) timeout_bound: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveResumeState<'a> {
    pub(crate) attempt_id: &'a str,
    pub(crate) status: LostCommandResumeStatus,
    pub(crate) timeout_bound: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ResumeEvidenceWritePlan {
    Write {
        status: LostCommandResumeStatus,
        timeout_bound: bool,
    },
    RemoveStale,
    AlreadyPersisted,
    SkipStale,
}

pub(crate) fn decide_resume_evidence_write(
    request: &ResumeEvidenceWriteRequest<'_>,
    live: Option<&LiveResumeState<'_>>,
    on_disk: &DurableResumeEvidenceState<'_>,
) -> ResumeEvidenceWritePlan {
    if request.status == LostCommandResumeStatus::PendingStart {
        return ResumeEvidenceWritePlan::SkipStale;
    }
    let Some(live) = live else {
        return match request.status {
            LostCommandResumeStatus::Completed | LostCommandResumeStatus::Reissued
                if matches!(
                    on_disk,
                    DurableResumeEvidenceState::Present {
                        attempt_id,
                        status: LostCommandResumeStatus::Running,
                        ..
                    } if *attempt_id == request.attempt_id
                ) =>
            {
                ResumeEvidenceWritePlan::RemoveStale
            }
            _ => ResumeEvidenceWritePlan::SkipStale,
        };
    };
    if live.attempt_id != request.attempt_id {
        return ResumeEvidenceWritePlan::SkipStale;
    }
    match request.status {
        LostCommandResumeStatus::PendingStart => ResumeEvidenceWritePlan::SkipStale,
        LostCommandResumeStatus::Running => {
            if live.status != LostCommandResumeStatus::Running {
                return ResumeEvidenceWritePlan::SkipStale;
            }
            if matches!(
                on_disk,
                DurableResumeEvidenceState::Present {
                    attempt_id,
                    status: LostCommandResumeStatus::Completed | LostCommandResumeStatus::Reissued,
                    ..
                } if *attempt_id == request.attempt_id
            ) {
                return ResumeEvidenceWritePlan::SkipStale;
            }
            if matches!(
                on_disk,
                DurableResumeEvidenceState::Present {
                    attempt_id,
                    status: LostCommandResumeStatus::Running,
                    timeout_bound,
                } if *attempt_id == request.attempt_id && *timeout_bound == live.timeout_bound
            ) {
                return ResumeEvidenceWritePlan::AlreadyPersisted;
            }
            ResumeEvidenceWritePlan::Write {
                status: LostCommandResumeStatus::Running,
                timeout_bound: live.timeout_bound,
            }
        }
        LostCommandResumeStatus::Completed => {
            if live.status != LostCommandResumeStatus::Completed {
                return ResumeEvidenceWritePlan::SkipStale;
            }
            if matches!(
                on_disk,
                DurableResumeEvidenceState::Present {
                    attempt_id,
                    status: LostCommandResumeStatus::Completed,
                    timeout_bound,
                } if *attempt_id == request.attempt_id && *timeout_bound == live.timeout_bound
            ) {
                return ResumeEvidenceWritePlan::AlreadyPersisted;
            }
            ResumeEvidenceWritePlan::Write {
                status: LostCommandResumeStatus::Completed,
                timeout_bound: live.timeout_bound,
            }
        }
        LostCommandResumeStatus::Reissued => {
            if live.status != LostCommandResumeStatus::Reissued {
                return ResumeEvidenceWritePlan::SkipStale;
            }
            let timeout_bound = live.timeout_bound || request.timeout_bound;
            if matches!(
                on_disk,
                DurableResumeEvidenceState::Present {
                    attempt_id,
                    status: LostCommandResumeStatus::Reissued,
                    timeout_bound: disk_timeout_bound,
                } if *attempt_id == request.attempt_id && *disk_timeout_bound == timeout_bound
            ) {
                return ResumeEvidenceWritePlan::AlreadyPersisted;
            }
            ResumeEvidenceWritePlan::Write {
                status: LostCommandResumeStatus::Reissued,
                timeout_bound,
            }
        }
    }
}

pub(crate) fn decide_resume_evidence_remove(
    live: Option<&LiveResumeState<'_>>,
    on_disk: &DurableResumeEvidenceState<'_>,
) -> bool {
    if matches!(on_disk, DurableResumeEvidenceState::Missing) {
        return false;
    }
    let Some(live) = live else {
        return true;
    };
    if live.status == LostCommandResumeStatus::PendingStart {
        return true;
    }
    matches!(
        on_disk,
        DurableResumeEvidenceState::Present { attempt_id, .. } if *attempt_id != live.attempt_id
    )
}

#[cfg(test)]
mod tests;
