use crate::multiplexer::types::{LostCommandResumeStatus, ShellActivity};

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
    pub(crate) deadline_command_lost: bool,
    pub(crate) deadline_opt_in_attempt_id: Option<&'a str>,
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
        LostCommandResumeStatus::PendingStart => {
            // Allow crash recovery only when the synchronously persisted deadline proved
            // this exact opt-in attempt had started running before the desk snapshot flushed.
            let proven_by_deadline = input.deadline_command_lost
                && input.deadline_opt_in_attempt_id == Some(attempt_id);
            if !proven_by_deadline {
                return LostCommandRestoreDecision::Skip(
                    LostCommandSkipReason::CommandNotConfirmedRunning,
                );
            }
        }
        LostCommandResumeStatus::Running => {}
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

#[cfg(test)]
mod tests;
