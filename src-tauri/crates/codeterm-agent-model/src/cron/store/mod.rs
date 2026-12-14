//! Cron job store — types, persistence, and per-concern impl modules.
//!
//! Layout:
//!   - [`schedule`] — pure schedule parsing/validation/computation
//!   - [`crud`]     — prepared CronStore changes + run history recording
//!   - [`tabs`]    — tab-ownership tracking + per-job log persistence
//!   - [`storage`] — legacy JSON or Storage backend and the staged commit boundary
//!
//! Public surface: types + the `CronStore` constructors / save below, with the
//! schedule helpers re-exported so callers keep using `cron::store::compute_next_run`
//! (and friends) unchanged.

mod accounting;
mod check;
#[cfg(test)]
mod corruption_tests;
mod crud;
#[cfg(test)]
mod restart_tests;
pub mod storage;
mod tabs;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
#[cfg(any(test, feature = "test-support"))]
use std::path::Path;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub use codeterm_cron::schedule::{
    cap_jitter_max_ms_at, compute_next_run, compute_next_run_at, compute_next_run_in,
    compute_next_run_jittered, compute_next_run_jittered_at, compute_next_run_jittered_in,
    parse_oneshot_schedule, parse_oneshot_schedule_at, parse_tz, to_6field, validate_schedule,
    validate_tz, MAX_CONSECUTIVE_FAILURES,
};

pub use crate::storage::CronCancelReason;
pub use check::CheckRefusal;
pub use crud::{CronChange, CronScope};
pub use crud::{Prepared, RunSession};
pub use storage::commit;
pub use storage::finish_run;
pub use storage::finish_run_with_summary;
#[cfg(any(test, feature = "test-support"))]
pub use storage::{decode_legacy_cron_file, read_legacy_cron_file, LegacyCronError};
pub use storage::{
    settle_port, CronCommitError, CronCommitted, CronStorageOptions, PortSettlement,
};
pub use tabs::write_log;

#[cfg(any(test, feature = "test-support"))]
use crate::cron::clock::system_clock;
use crate::cron::clock::SharedClock;
#[cfg(any(test, feature = "test-support"))]
use crate::persisted_state::{Loaded, StateFile};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
pub enum CronRunStatus {
    Running,
    AwaitingOwnerPrompt,
    Success,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
pub struct CronRunInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub owner_instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cancel_reason: Option<CronCancelReason>,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub scheduled_occurrence_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fired_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub late_by_ms: Option<u64>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub status: CronRunStatus,
    pub tab_id: Option<String>,
    // session_id + cwd captured before the hidden tab closes so the read-only chat-ui can resolve and render this past run's jsonl.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub report_delivery: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
pub struct CronJob {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    pub workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub team_id: Option<String>,
    pub schedule: String,
    pub enabled: bool,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reasoning_effort: Option<String>,
    pub task: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub role: Option<String>,
    /// Mem skill slug (`domios mem skill new <slug>`) resolved and injected
    /// into the task brief at fire time — see `cron::scheduler::fire_job`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub skill: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub creator_tab_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub report_target_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub oneshot: bool,
    #[serde(default = "default_max_history")]
    pub max_history: usize,
    pub created_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_run: Option<CronRunInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_run: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(skip)]
    pub next_occurrence_at: Option<u64>,
    /// None → 10% of interval clamped to [1m, 30m]. Some(0) → off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub jitter_max_ms: Option<u64>,
    /// IANA timezone (e.g. "Europe/Riga"). None → UTC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tz: Option<String>,
    /// Per-cron run timeout. None → fall back to global memory.worker_timeout_seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub timeout_seconds: Option<u64>,
    /// Shell command a timed run must pass (exit 0) before its agent starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub check: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub consecutive_failures: u32,
    #[serde(default, skip_serializing_if = "is_false")]
    pub protected: bool,
}

impl CronJob {
    pub fn occurrence(&self) -> Option<codeterm_cron::occurrence::Occurrence> {
        Some(codeterm_cron::occurrence::Occurrence {
            scheduled_at: self.next_occurrence_at?,
            due_at: self.next_run?,
        })
    }

    fn set_occurrence(&mut self, occurrence: Option<codeterm_cron::occurrence::Occurrence>) {
        self.next_occurrence_at = occurrence.map(|slot| slot.scheduled_at);
        self.next_run = occurrence.map(|slot| slot.due_at);
    }

    pub fn is_plan_control_loop(&self) -> bool {
        self.protected && self.role.as_deref() == Some("curator")
    }
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

fn default_max_history() -> usize {
    100
}

fn is_false(v: &bool) -> bool {
    !v
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CronFile {
    version: String,
    jobs: Vec<CronJob>,
    history: HashMap<String, Vec<CronRunInfo>>,
}

impl Default for CronFile {
    fn default() -> Self {
        Self {
            version: "1".to_string(),
            jobs: Vec::new(),
            history: HashMap::new(),
        }
    }
}

/// Cache of committed cron state. Under the legacy JSON backend the cache is the
/// authority; under Storage it holds only what a commit or committed read published.
pub struct CronStore {
    file: CronFile,
    backend: storage::Backend,
    logs_root: PathBuf,
    tab_owners: HashMap<String, (String, String)>,
    clock: SharedClock,
    default_agent_provider: String,
}

impl CronStore {
    #[cfg(any(test, feature = "test-support"))]
    pub fn new() -> Self {
        Self::new_with_clock(system_clock())
    }

    /// Production path + an injected clock — the daemon uses this with a
    /// MockClock when CODETERM_TEST_CLOCK=1 (e2e time travel).
    #[cfg(any(test, feature = "test-support"))]
    pub fn new_with_clock(clock: SharedClock) -> Self {
        let dir = crate::paths::data_dir();
        Self::load(
            dir.join("crons.json"),
            clock,
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn new_with_path(path: PathBuf) -> Self {
        Self::load(
            path,
            system_clock(),
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn new_with_path_and_clock(path: PathBuf, clock: SharedClock) -> Self {
        Self::load(
            path,
            clock,
            crate::config::schema::AppConfig::default()
                .general_agent
                .agent_provider,
        )
    }

    /// A crons.json that fails to load is preserved and recovered from backup;
    /// without one the store runs on an empty in-memory file and every save is
    /// refused, so built-in jobs are merged in memory only.
    #[cfg(any(test, feature = "test-support"))]
    fn load(file_path: PathBuf, clock: SharedClock, default_agent_provider: String) -> Self {
        let file = match state_file(&file_path).load(parse_cron_file) {
            Loaded::Parsed(file) | Loaded::Recovered { value: file, .. } => file,
            Loaded::Missing | Loaded::Unrecoverable { .. } => CronFile::default(),
        };
        let logs_root = file_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("crons");
        Self {
            file,
            backend: storage::Backend::Legacy(file_path),
            logs_root,
            tab_owners: HashMap::new(),
            clock,
            default_agent_provider,
        }
    }

    /// Current time from the store's clock — the single time source for
    /// everything cron (scheduler ticks, run records, next-run math).
    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    /// Legacy JSON save; a Storage-backed store refuses it.
    #[cfg(any(test, feature = "test-support"))]
    pub fn save(&self) -> Result<(), String> {
        let path = self.backend.legacy_path()?;
        let json = serde_json::to_string_pretty(&self.file).map_err(|e| e.to_string())?;
        state_file(path).save(&json)
    }
}

#[cfg(any(test, feature = "test-support"))]
fn state_file(path: &Path) -> StateFile {
    StateFile::new(path)
        .with_private_permissions()
        .with_validator(validate_cron_file)
}

#[cfg(any(test, feature = "test-support"))]
fn parse_cron_file(text: &str) -> Result<CronFile, String> {
    serde_json::from_str(text).map_err(|error| error.to_string())
}

#[cfg(any(test, feature = "test-support"))]
fn validate_cron_file(text: &str) -> Result<(), String> {
    parse_cron_file(text).map(|_| ())
}

#[derive(Debug, Clone, Deserialize)]
pub struct CronCreateParams {
    pub name: String,
    pub workspace_id: String,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub detach_from_team: bool,
    pub schedule: String,
    pub task: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub skill: Option<String>,
    #[serde(default)]
    pub creator_tab_id: Option<String>,
    #[serde(default)]
    pub report_target_tab_id: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub max_history: Option<usize>,
    #[serde(default)]
    pub oneshot: Option<bool>,
    #[serde(default)]
    pub jitter_max_ms: Option<u64>,
    #[serde(default)]
    pub tz: Option<String>,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    #[serde(default)]
    pub check: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CronUpdateParams {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub report_target_tab_id: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub schedule: Option<String>,
    #[serde(default)]
    pub task: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    /// `Some("")` clears the skill back to none. `Some(non-empty)` sets it. `None` leaves unchanged.
    #[serde(default)]
    pub skill: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub max_history: Option<usize>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub jitter_max_ms: Option<u64>,
    /// `Some("")` clears tz back to UTC. `Some(non-empty)` sets it. `None` leaves unchanged.
    #[serde(default)]
    pub tz: Option<String>,
    /// `Some(0)` clears the override (back to global). `Some(non-zero)` sets it. `None` leaves unchanged.
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    /// `Some("")` clears the check. `Some(non-empty)` sets it. `None` leaves unchanged.
    #[serde(default)]
    pub check: Option<String>,
}

#[cfg(any(test, feature = "test-support"))]
impl CronStore {
    pub fn test_tab_owner_count(&self) -> usize {
        self.tab_owners.len()
    }

    pub fn test_history_snapshot(&self) -> HashMap<String, Vec<CronRunInfo>> {
        self.file.history.clone()
    }
}
