use codeterm_plugin::provider_cli::ProviderCliUpdateJob;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    LazyLock,
};

pub use crate::service::provider_update::reserve_active_update as reserve;

pub const BACKGROUND_WARNING_NOTE: &str = "background part was not updated";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateOutcome {
    /// Command exited 0 and the installed version / presence verified.
    Succeeded,
    /// A newer version (or the expected target) is installed after the command finished,
    /// even though the command returned a non-zero exit code (for example, a background step failed).
    SucceededWithWarning,
    /// Update did not succeed (timed out, CLI missing, or installed version did not advance).
    Failed,
}

impl UpdateOutcome {
    pub fn is_success(self) -> bool {
        !matches!(self, Self::Failed)
    }
}

#[derive(Debug, Clone)]
struct RecordedJob {
    job: ProviderCliUpdateJob,
    baseline_version: Option<String>,
    target_version: Option<String>,
}

static JOBS: LazyLock<Mutex<HashMap<String, RecordedJob>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static REVISION: AtomicU64 = AtomicU64::new(0);

pub fn record(
    provider: &str,
    job: ProviderCliUpdateJob,
    baseline_version: Option<String>,
    target_version: Option<String>,
) {
    JOBS.lock().insert(
        provider.to_owned(),
        RecordedJob {
            job,
            baseline_version,
            target_version,
        },
    );
    REVISION.fetch_add(1, Ordering::Release);
}

pub fn job_for_detected(
    provider: &str,
    detected_version: Option<&str>,
    latest_version: Option<&str>,
) -> Option<ProviderCliUpdateJob> {
    let recorded = JOBS.lock().get(provider).cloned()?;
    resolve_recorded_job(&recorded, detected_version, latest_version)
}

pub fn failed_tab(provider: &str) -> Option<String> {
    let recorded = JOBS
        .lock()
        .get(provider)
        .filter(|recorded| recorded.job.state == "failed" && !recorded.job.tab_id.is_empty())
        .map(|recorded| recorded.job.tab_id.clone());
    recorded.or_else(|| crate::service::provider_update::failed_update_tab(provider))
}

fn resolve_recorded_job(
    recorded: &RecordedJob,
    detected_version: Option<&str>,
    latest_version: Option<&str>,
) -> Option<ProviderCliUpdateJob> {
    match recorded.job.state.as_str() {
        "running" => Some(recorded.job.clone()),
        "failed" => {
            if recorded
                .target_version
                .as_deref()
                .is_some_and(|target| version_at_least(detected_version, Some(target)))
            {
                return None;
            }
            if recorded
                .baseline_version
                .as_deref()
                .is_some_and(|base| version_is_newer(Some(base), detected_version))
            {
                return None;
            }
            Some(recorded.job.clone())
        }
        "succeeded" => {
            if latest_version.is_some()
                || recorded
                    .target_version
                    .as_deref()
                    .is_some_and(|target| version_is_newer(Some(target), detected_version))
            {
                return None;
            }
            Some(recorded.job.clone())
        }
        _ => Some(recorded.job.clone()),
    }
}

pub fn revision() -> u64 {
    REVISION.load(Ordering::Acquire)
}

fn parse_semver(version: &str) -> Option<semver::Version> {
    semver::Version::parse(version.trim().trim_start_matches(['v', 'V'])).ok()
}

pub fn version_is_newer(old: Option<&str>, new: Option<&str>) -> bool {
    matches!(
        (old.and_then(parse_semver), new.and_then(parse_semver)),
        (Some(old), Some(new)) if new > old
    )
}

pub fn version_at_least(actual: Option<&str>, expected: Option<&str>) -> bool {
    matches!(
        (actual.and_then(parse_semver), expected.and_then(parse_semver)),
        (Some(actual), Some(expected)) if actual >= expected
    )
}

fn version_matches(actual: Option<&str>, expected: Option<&str>) -> bool {
    match (
        actual.and_then(parse_semver),
        expected.and_then(parse_semver),
    ) {
        (Some(a), Some(e)) => a == e,
        _ => expected.is_some() && actual.map(str::trim) == expected.map(str::trim),
    }
}

pub fn evaluate_update_outcome(
    explicit_update: bool,
    completed: bool,
    exit_code: Option<i32>,
    installed: Option<bool>,
    old_version: Option<&str>,
    expected_version: Option<&str>,
    new_version: Option<&str>,
) -> UpdateOutcome {
    if !completed || exit_code.is_none() || installed != Some(true) || new_version.is_none() {
        return UpdateOutcome::Failed;
    }
    let unchanged = old_version.is_some() && version_matches(new_version, old_version);
    let newer_than_before = version_is_newer(old_version, new_version);
    let at_target = expected_version.is_some()
        && (version_matches(new_version, expected_version)
            || version_at_least(new_version, expected_version));

    if explicit_update {
        if !at_target || unchanged {
            return UpdateOutcome::Failed;
        }
        return if exit_code == Some(0) {
            UpdateOutcome::Succeeded
        } else {
            UpdateOutcome::SucceededWithWarning
        };
    }

    let updated = newer_than_before || (at_target && !unchanged);
    if updated {
        return if exit_code == Some(0) {
            UpdateOutcome::Succeeded
        } else {
            UpdateOutcome::SucceededWithWarning
        };
    }

    if exit_code == Some(0) && expected_version.is_none() && (old_version.is_none() || unchanged) {
        return UpdateOutcome::Succeeded;
    }

    UpdateOutcome::Failed
}

/// After a verified update, standalone installs keep only the current and previous releases.
pub fn prune_releases(
    svc: &crate::service::ServiceContext,
    provider: &str,
    executable: Option<&std::path::Path>,
) {
    let capability = svc
        .agent_registry
        .provider_arc(provider)
        .and_then(|provider| provider.provider_self_update_capability());
    let (Some(capability), Some(executable)) = (capability, executable) else {
        return;
    };
    match codeterm_plugin::provider_self_update::prune_standalone_releases(&capability, executable)
    {
        Ok(removed) => {
            for path in removed {
                log::info!("[provider-cli] pruned old release {}", path.display());
            }
        }
        Err(error) => log::warn!("[provider-cli] {provider} release pruning skipped: {error}"),
    }
}

pub fn windows_update_path(system_root: &str, path: &str) -> String {
    format!(
        "{}\\System32;{path}",
        system_root.trim_end_matches(['\\', '/'])
    )
}

pub fn prepare_command(command: String, platform: &str) -> Result<String, String> {
    if platform != "windows" {
        return Ok(command);
    }
    let root = std::env::var("SystemRoot")
        .map_err(|_| "SystemRoot is unavailable for the CLI update job".to_string())?;
    let prefix = windows_update_path(&root, "").replace('\'', "''");
    // The utility shell and installer children must prefer Windows tar over Git's GNU tar.
    // Windows PowerShell's web progress bar redraws per chunk and stalls large downloads.
    Ok(format!(
        "$env:Path = '{prefix}' + $env:Path; $ProgressPreference = 'SilentlyContinue'; {command}"
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn windows_update_path_prefers_system_tar_and_preserves_inherited_entries() {
        let inherited = r"C:\Program Files\Git\usr\bin;C:\Windows\System32;C:\custom";
        assert_eq!(
            super::windows_update_path(r"C:\Windows\", inherited),
            format!("C:\\Windows\\System32;{inherited}")
        );
        assert_eq!(
            super::windows_update_path("D:/Windows/", ""),
            "D:/Windows\\System32;"
        );
    }

    #[test]
    fn windows_installer_runs_without_the_web_progress_bar() {
        let command = "opaque-installer --flag".to_string();
        assert_eq!(
            super::prepare_command(command.clone(), "linux").unwrap(),
            command
        );
        if std::env::var("SystemRoot").is_ok() {
            let prepared = super::prepare_command(command.clone(), "windows").unwrap();
            assert!(prepared.starts_with("$env:Path = "), "{prepared}");
            assert!(
                prepared.ends_with(&format!(
                    "$ProgressPreference = 'SilentlyContinue'; {command}"
                )),
                "{prepared}"
            );
        }
    }

    #[test]
    fn outcome_judges_by_fresh_installed_version_table() {
        use super::{evaluate_update_outcome, UpdateOutcome};

        struct Case {
            name: &'static str,
            explicit: bool,
            completed: bool,
            exit_code: Option<i32>,
            installed: Option<bool>,
            old: Option<&'static str>,
            expected: Option<&'static str>,
            new: Option<&'static str>,
            want: UpdateOutcome,
        }

        let cases = [
            Case {
                name: "generic exit 0 with newer version -> clean succeeded",
                explicit: false,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.180.0"),
                want: UpdateOutcome::Succeeded,
            },
            Case {
                name: "generic exit 1 with newer version -> succeeded with warning",
                explicit: false,
                completed: true,
                exit_code: Some(1),
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.180.0"),
                want: UpdateOutcome::SucceededWithWarning,
            },
            Case {
                name: "generic killed even if newer version is readable -> failed",
                explicit: false,
                completed: true,
                exit_code: None,
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.180.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic exit 0 unchanged with no newer version known -> nothing to install",
                explicit: false,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("2.3.0"),
                expected: None,
                new: Some("2.3.0"),
                want: UpdateOutcome::Succeeded,
            },
            Case {
                name: "generic exit 0 unchanged while newer target known (shadowed PATH) -> failed",
                explicit: false,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.179.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic exit 1 unchanged -> failed",
                explicit: false,
                completed: true,
                exit_code: Some(1),
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.179.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic killed without newer version -> failed",
                explicit: false,
                completed: true,
                exit_code: None,
                installed: Some(true),
                old: Some("0.179.0"),
                expected: None,
                new: Some("0.179.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic timed out without newer version -> failed",
                explicit: false,
                completed: false,
                exit_code: None,
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.179.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic timed out even if newer binary is on disk -> failed",
                explicit: false,
                completed: false,
                exit_code: None,
                installed: Some(true),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.180.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic unreadable post-update version on exit 0 -> failed",
                explicit: false,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("0.179.0"),
                expected: None,
                new: None,
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic downgraded version on exit 0 -> failed",
                explicit: false,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("0.180.0"),
                expected: None,
                new: Some("0.179.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "generic missing CLI -> failed",
                explicit: false,
                completed: true,
                exit_code: Some(0),
                installed: Some(false),
                old: Some("0.179.0"),
                expected: Some("0.180.0"),
                new: Some("0.180.0"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "explicit exit 0 at target -> succeeded",
                explicit: true,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("1.2.2"),
                expected: Some("1.2.3"),
                new: Some("1.2.3"),
                want: UpdateOutcome::Succeeded,
            },
            Case {
                name: "explicit exit 1 at target -> succeeded with warning",
                explicit: true,
                completed: true,
                exit_code: Some(1),
                installed: Some(true),
                old: Some("1.2.2"),
                expected: Some("1.2.3"),
                new: Some("1.2.3"),
                want: UpdateOutcome::SucceededWithWarning,
            },
            Case {
                name: "explicit unchanged at target -> failed",
                explicit: true,
                completed: true,
                exit_code: Some(1),
                installed: Some(true),
                old: Some("1.2.3"),
                expected: Some("1.2.3"),
                new: Some("1.2.3"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "explicit below target -> failed",
                explicit: true,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: Some("1.2.1"),
                expected: Some("1.2.3"),
                new: Some("1.2.2"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "explicit unknown install status -> failed",
                explicit: true,
                completed: true,
                exit_code: Some(0),
                installed: None,
                old: Some("1.2.2"),
                expected: Some("1.2.3"),
                new: Some("1.2.3"),
                want: UpdateOutcome::Failed,
            },
            Case {
                name: "explicit missing target and version -> failed",
                explicit: true,
                completed: true,
                exit_code: Some(0),
                installed: Some(true),
                old: None,
                expected: None,
                new: None,
                want: UpdateOutcome::Failed,
            },
        ];

        for case in cases {
            assert_eq!(
                evaluate_update_outcome(
                    case.explicit,
                    case.completed,
                    case.exit_code,
                    case.installed,
                    case.old,
                    case.expected,
                    case.new,
                ),
                case.want,
                "case: {}",
                case.name
            );
        }
    }

    #[test]
    fn stale_failed_job_clears_once_installed_version_is_current() {
        use super::{resolve_recorded_job, RecordedJob};
        use codeterm_plugin::provider_cli::ProviderCliUpdateJob;

        let failed = RecordedJob {
            job: ProviderCliUpdateJob {
                tab_id: "tab-u".into(),
                state: "failed".into(),
                summary: "fixture CLI update: command failed with exit code 1; CLI installed"
                    .into(),
            },
            baseline_version: Some("0.179.0".into()),
            target_version: Some("0.180.0".into()),
        };
        assert!(resolve_recorded_job(&failed, Some("0.179.0"), Some("0.180.0")).is_some());
        // Offline / absent latest_version or unreadable version must NOT drop a failed job prematurely.
        assert!(resolve_recorded_job(&failed, Some("0.179.0"), None).is_some());
        assert!(resolve_recorded_job(&failed, None, None).is_some());
        // Once detected_version proves the CLI caught up, the stale failure clears.
        assert!(resolve_recorded_job(&failed, Some("0.180.0"), None).is_none());
        assert!(resolve_recorded_job(&failed, Some("0.180.0"), Some("0.180.0")).is_none());
        assert!(resolve_recorded_job(&failed, Some("0.181.0"), None).is_none());
    }
}
