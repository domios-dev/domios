//! Whether an install changed the installed build, and why it did not.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Marks a same-build reinstall for the window, which offers no retry for it.
pub const SAME_BUILD_KIND: &str = "install_same_build";
const SAME_BUILD_REASON: &str = "The installer finished; this is the same build as before.";
/// A helper that has not reported by then is not going to.
pub const ATTEMPT_AGE_LIMIT_MS: u64 = 10 * 60 * 1000;

/// Written before a local installer runs; a later app start settles it once the helper reports.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallAttempt {
    pub before_build: String,
    pub installer: PathBuf,
    #[serde(default)]
    pub started_at_ms: u64,
    /// Set when the app already knows the helper never ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallResult {
    pub before_build: String,
    pub after_build: String,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The local installer "Try again" runs instead of asking the release channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installer: Option<PathBuf>,
    /// The installer succeeded over its own build, so there is nothing to retry.
    #[serde(default)]
    pub same_build: bool,
}

impl InstallResult {
    /// Only a different build counts as installed, whatever the installer claimed.
    pub fn judge(
        before_build: String,
        after_build: &str,
        installer: Option<PathBuf>,
        cause: impl FnOnce() -> String,
    ) -> Self {
        let installed = before_build != after_build;
        Self {
            reason: (!installed).then(cause),
            installer: installer.filter(|_| !installed),
            after_build: after_build.to_owned(),
            before_build,
            installed,
            same_build: false,
        }
    }

    /// What the window is told: a same-build reinstall is typed, so it is not offered a retry.
    pub fn notice(&self) -> Option<String> {
        let reason = self.reason.as_deref()?;
        Some(if self.same_build {
            serde_json::json!({ "kind": SAME_BUILD_KIND, "message": reason }).to_string()
        } else {
            reason.to_owned()
        })
    }

    /// What callers may see: only a result about the running build, without the local path.
    pub fn report_for(mut self, running_build: &str) -> Option<Self> {
        self.installer = None;
        (self.after_build == running_build).then_some(self)
    }

    pub fn summary(&self) -> String {
        if self.installed {
            format!(
                "Installed build: {} -> {}",
                self.before_build, self.after_build
            )
        } else {
            format!(
                "Installed build: {} (unchanged). {}",
                self.after_build,
                self.reason.as_deref().unwrap_or_default()
            )
        }
    }
}

pub fn local_failure_reason(refusal: Option<&str>, exit_code: Option<i32>) -> String {
    match (refusal, exit_code) {
        (Some(refusal), _) => refusal.to_owned(),
        (None, Some(code)) => format!("The installer stopped with exit code {code}."),
        (None, None) => "The installer did not report a result.".into(),
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

pub fn attempt_path(data: &Path) -> PathBuf {
    data.join("install-attempt.json")
}

pub fn exit_code_path(data: &Path) -> PathBuf {
    data.join("install-attempt.exit")
}

pub fn result_path(data: &Path) -> PathBuf {
    data.join("install-result.json")
}

/// A new attempt retires everything an earlier one left behind.
pub fn begin(data: &Path, attempt: &InstallAttempt) -> Result<(), String> {
    clear(data)?;
    remove(&exit_code_path(data))?;
    write(&attempt_path(data), attempt)
}

/// Every apply starts here, so an old result never drives a later "Try again".
pub fn clear(data: &Path) -> Result<(), String> {
    remove(&result_path(data))
}

/// The helper never started, so there is nothing for a later start to settle.
pub fn abandon(data: &Path) -> Result<(), String> {
    remove(&attempt_path(data))?;
    remove(&exit_code_path(data))
}

/// Consumes a finished attempt, so it is reported once; an installer still running is left alone.
pub fn settle(
    data: &Path,
    running_build: &str,
    refusal: Option<&str>,
    now_ms: u64,
) -> Result<Option<InstallResult>, String> {
    let Some(attempt) = read::<InstallAttempt>(&attempt_path(data))? else {
        return Ok(None);
    };
    let exit_code: Option<i32> = std::fs::read_to_string(exit_code_path(data))
        .ok()
        .and_then(|text| text.trim().parse().ok());
    let unchanged = attempt.before_build == running_build;
    let finished = !unchanged
        || exit_code.is_some()
        || attempt.failure.is_some()
        || now_ms.saturating_sub(attempt.started_at_ms) >= ATTEMPT_AGE_LIMIT_MS;
    if !finished {
        return Ok(None);
    }
    let refusal = refusal.map(str::trim).filter(|text| !text.is_empty());
    let same_build =
        unchanged && attempt.failure.is_none() && refusal.is_none() && exit_code == Some(0);
    let failure = attempt.failure;
    let mut result = InstallResult::judge(
        attempt.before_build,
        running_build,
        Some(attempt.installer).filter(|_| !same_build),
        || match failure {
            Some(failure) => failure,
            None if same_build => SAME_BUILD_REASON.into(),
            None => local_failure_reason(refusal, exit_code),
        },
    );
    result.same_build = same_build;
    abandon(data)?;
    write_result(data, &result)?;
    Ok(Some(result))
}

pub fn write_result(data: &Path, result: &InstallResult) -> Result<(), String> {
    write(&result_path(data), result)
}

pub fn read_result(data: &Path) -> Result<Option<InstallResult>, String> {
    read(&result_path(data))
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| format!("{}: {error}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    let staging = path.with_extension("pending");
    std::fs::write(&staging, bytes)
        .and_then(|()| std::fs::rename(&staging, path))
        .map_err(|error| format!("{}: {error}", path.display()))
}

fn remove(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("{}: {error}", path.display()))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests;
