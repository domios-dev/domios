//! Whether an install changed the installed build, and why it did not.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Written before a local installer runs; the next app start settles it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallAttempt {
    pub before_build: String,
    pub installer: PathBuf,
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
        }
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
    match (
        refusal.map(str::trim).filter(|text| !text.is_empty()),
        exit_code,
    ) {
        (Some(refusal), _) => refusal.to_owned(),
        (None, Some(0)) => "The installer finished, but the installed build is the same.".into(),
        (None, Some(code)) => format!("The installer stopped with exit code {code}."),
        (None, None) => "The installer did not report a result.".into(),
    }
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

pub fn begin(data: &Path, attempt: &InstallAttempt) -> Result<(), String> {
    remove(&exit_code_path(data))?;
    write(&attempt_path(data), attempt)
}

/// Consumes the pending attempt, so one relaunch reports it once.
pub fn settle(
    data: &Path,
    running_build: &str,
    refusal: Option<&str>,
) -> Result<Option<InstallResult>, String> {
    let Some(attempt) = read::<InstallAttempt>(&attempt_path(data))? else {
        return Ok(None);
    };
    let exit_code = std::fs::read_to_string(exit_code_path(data))
        .ok()
        .and_then(|text| text.trim().parse().ok());
    let result = InstallResult::judge(
        attempt.before_build,
        running_build,
        Some(attempt.installer),
        || local_failure_reason(refusal, exit_code),
    );
    remove(&attempt_path(data))?;
    remove(&exit_code_path(data))?;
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
