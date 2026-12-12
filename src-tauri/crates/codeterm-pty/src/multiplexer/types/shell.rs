use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum LostCommandResumeStatus {
    #[default]
    PendingStart,
    Running,
    Reissued,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LostCommandResume {
    pub attempt_id: String,
    pub status: LostCommandResumeStatus,
    #[serde(default)]
    pub timeout_bound: bool,
}

impl LostCommandResume {
    pub fn pending_start(timeout_bound: bool) -> Self {
        Self {
            attempt_id: format!("util_resume_{}", uuid::Uuid::new_v4().simple()),
            status: LostCommandResumeStatus::PendingStart,
            timeout_bound,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct CloseRestoreTabState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub utility_owner_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paired_planner_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub lost_command_resume: Option<LostCommandResume>,
    pub command: Option<String>,
    pub stopped: bool,
    pub record_id: Option<String>,
    pub exact_session: bool,
}

impl CloseRestoreTabState {
    pub fn claim_rerun(&mut self) -> Result<Option<String>, String> {
        if !self.stopped {
            return Err("Restored shell has already been started".into());
        }
        self.stopped = false;
        if let Some(resume) = self.lost_command_resume.as_mut() {
            if matches!(
                resume.status,
                LostCommandResumeStatus::PendingStart | LostCommandResumeStatus::Running
            ) {
                resume.status = LostCommandResumeStatus::Reissued;
            }
        }
        Ok(self.command.clone())
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ShellPurpose {
    Build,
    Dev,
    Qa,
    Deploy,
    Logs,
    Db,
    #[default]
    Shell,
}

impl ShellPurpose {
    pub const ALL: [Self; 7] = [
        Self::Build,
        Self::Dev,
        Self::Qa,
        Self::Deploy,
        Self::Logs,
        Self::Db,
        Self::Shell,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Build => "build",
            Self::Dev => "dev",
            Self::Qa => "qa",
            Self::Deploy => "deploy",
            Self::Logs => "logs",
            Self::Db => "db",
            Self::Shell => "shell",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ShellActivity {
    #[default]
    Unknown,
    Running,
    Idle,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellCommandState {
    pub activity: ShellActivity,
    pub last_exit_code: Option<i32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utility_owner_survives_shell_restore() {
        let state = CloseRestoreTabState {
            utility_owner_tab_id: Some("owner".into()),
            command: Some("build".into()),
            stopped: true,
            ..Default::default()
        };
        let mut restored: CloseRestoreTabState =
            serde_json::from_value(serde_json::to_value(state).unwrap()).unwrap();
        assert_eq!(restored.claim_rerun().unwrap().as_deref(), Some("build"));
        assert_eq!(restored.utility_owner_tab_id.as_deref(), Some("owner"));
    }

    #[test]
    fn manual_claim_rerun_consumes_opt_in_lost_command_resume() {
        let state = CloseRestoreTabState {
            utility_owner_tab_id: Some("owner".into()),
            lost_command_resume: Some(LostCommandResume {
                attempt_id: "util_resume_attempt".into(),
                status: LostCommandResumeStatus::Running,
                timeout_bound: true,
            }),
            command: Some("build".into()),
            stopped: true,
            ..Default::default()
        };
        let mut restored: CloseRestoreTabState =
            serde_json::from_value(serde_json::to_value(state).unwrap()).unwrap();
        assert_eq!(restored.claim_rerun().unwrap().as_deref(), Some("build"));
        let resume = restored.lost_command_resume.as_ref().unwrap();
        assert_eq!(resume.attempt_id, "util_resume_attempt");
        assert_eq!(resume.status, LostCommandResumeStatus::Reissued);
        assert!(resume.timeout_bound);
        assert!(restored.claim_rerun().is_err());

        let untimed = LostCommandResume {
            attempt_id: "util_resume_untimed".into(),
            status: LostCommandResumeStatus::Running,
            timeout_bound: false,
        };
        let encoded = serde_json::to_value(&untimed).unwrap();
        assert_eq!(encoded["timeout_bound"], serde_json::json!(false));
        let legacy: LostCommandResume = serde_json::from_str(
            r#"{"attempt_id":"util_resume_legacy","status":"running"}"#,
        )
        .unwrap();
        assert!(!legacy.timeout_bound);
    }
}
