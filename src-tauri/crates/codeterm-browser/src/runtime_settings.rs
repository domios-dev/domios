use std::io::Read;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::locator::{self, BrowserFamily, EnvFacts, HostOs, LocateError, LocatedBrowser};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserChoice {
    #[default]
    Auto,
    System,
    Bundled,
    Custom,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct BrowserPreference {
    pub choice: BrowserChoice,
    pub custom_path: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BrowserCandidate {
    pub kind: &'static str,
    pub path: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
pub struct BundledBrowser {
    pub installed: bool,
    pub version: Option<String>,
    pub install_supported: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct BrowserRuntimeView {
    pub status: &'static str,
    pub choice: BrowserChoice,
    pub active: Option<BrowserCandidate>,
    pub detected: Vec<BrowserCandidate>,
    pub bundled: BundledBrowser,
    pub custom_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<BrowserInstallFailure>,
}

#[derive(Clone, Debug, Serialize)]
pub struct BrowserInstallFailure {
    pub code: &'static str,
    pub message: String,
    pub operation_id: String,
}

pub struct RuntimeSettings {
    root: PathBuf,
    preference: Mutex<BrowserPreference>,
}

pub fn platform() -> Option<&'static str> {
    platform_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn platform_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Some("win64"),
        ("windows", "x86" | "aarch64") => Some("win32"),
        ("macos", "x86_64") => Some("mac-x64"),
        ("macos", "aarch64") => Some("mac-arm64"),
        ("linux", "x86_64") => Some("linux64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        _ => None,
    }
}

pub fn installed_binary(root: &Path, platform: &str) -> PathBuf {
    let relative = match platform {
        "win64" => "chrome-win64/chrome.exe",
        "win32" => "chrome-win32/chrome.exe",
        "mac-x64" => "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "mac-arm64" => "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "linux64" => "chrome-linux64/chrome",
        "linux-arm64" => "chrome-linux-arm64/chrome",
        _ => "unsupported",
    };
    root.join("current").join(relative)
}

fn candidate_kind(family: BrowserFamily) -> &'static str {
    match family {
        BrowserFamily::Chrome => "chrome",
        BrowserFamily::Chromium => "chromium",
        BrowserFamily::Edge => "edge",
        BrowserFamily::Configured => "custom",
    }
}

pub fn usable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn detected() -> Vec<BrowserCandidate> {
    locator::candidates(HostOs::current(), &EnvFacts::current())
        .into_iter()
        .filter(|candidate| usable(&candidate.path))
        .map(|candidate| BrowserCandidate {
            kind: candidate_kind(candidate.family),
            path: candidate.path,
        })
        .collect()
}

fn choose_active(
    choice: BrowserChoice,
    system: &[BrowserCandidate],
    bundled: Option<BrowserCandidate>,
    custom: Option<BrowserCandidate>,
) -> Option<BrowserCandidate> {
    match choice {
        BrowserChoice::Auto => system.first().cloned().or(bundled),
        BrowserChoice::System => system.first().cloned(),
        BrowserChoice::Bundled => bundled,
        BrowserChoice::Custom => custom,
    }
}

impl RuntimeSettings {
    pub fn new(data_dir: &Path) -> Self {
        let root = data_dir.join("browser-runtime");
        let settings_path = root.join("settings.json");
        let preference = std::fs::File::open(settings_path)
            .ok()
            .and_then(|file| {
                let mut bytes = Vec::new();
                file.take(65537).read_to_end(&mut bytes).ok()?;
                (bytes.len() <= 65536).then_some(bytes)
            })
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            root,
            preference: Mutex::new(preference),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn set(&self, choice: BrowserChoice, path: Option<PathBuf>) -> Result<(), String> {
        let mut preference = self.preference.lock();
        let path = path.or_else(|| preference.custom_path.clone());
        if choice == BrowserChoice::Custom
            && path
                .as_ref()
                .is_none_or(|path| path.as_os_str().is_empty() || !path.is_absolute())
        {
            return Err("Choose an absolute browser executable path".into());
        }
        let next = BrowserPreference {
            choice,
            custom_path: if choice == BrowserChoice::Custom {
                path
            } else {
                preference.custom_path.clone()
            },
        };
        let bytes = serde_json::to_vec(&next).map_err(|error| error.to_string())?;
        codeterm_util::private_file::write_atomic(&self.root.join("settings.json"), &bytes)
            .map_err(|error| error.to_string())?;
        *preference = next;
        Ok(())
    }

    pub fn view(&self) -> BrowserRuntimeView {
        let preference = self.preference.lock().clone();
        let detected = detected();
        let bundle_path = platform().map(|platform| installed_binary(&self.root, platform));
        let bundled = bundle_path
            .filter(|path| usable(path))
            .map(|path| BrowserCandidate {
                kind: "chrome_for_testing",
                path,
            });
        let installed = bundled.is_some();
        let custom = preference
            .custom_path
            .as_ref()
            .filter(|path| usable(path))
            .map(|path| BrowserCandidate {
                kind: "custom",
                path: path.clone(),
            });
        let active = choose_active(preference.choice, &detected, bundled, custom);
        BrowserRuntimeView {
            status: if active.is_some() {
                "ready"
            } else {
                "needs_browser"
            },
            choice: preference.choice,
            active,
            detected,
            bundled: BundledBrowser {
                installed,
                version: std::fs::File::open(self.root.join("current/version"))
                    .ok()
                    .and_then(|file| {
                        let mut version = String::new();
                        file.take(129).read_to_string(&mut version).ok()?;
                        (version.len() <= 128).then_some(version)
                    }),
                install_supported: platform().is_some(),
            },
            custom_path: preference.custom_path,
            operation_id: None,
            phase: None,
            failure: None,
        }
    }

    pub fn select(&self) -> Result<LocatedBrowser, LocateError> {
        let view = self.view();
        match view.active {
            Some(active) => Ok(LocatedBrowser {
                family: match active.kind {
                    "chrome" => BrowserFamily::Chrome,
                    "chromium" | "chrome_for_testing" => BrowserFamily::Chromium,
                    "edge" => BrowserFamily::Edge,
                    _ => BrowserFamily::Configured,
                },
                binary: active.path,
            }),
            None if view.choice == BrowserChoice::Custom => Err(LocateError::ConfiguredMissing(
                view.custom_path.unwrap_or_default(),
            )),
            None => Err(LocateError::NotFound {
                searched: view.detected.len(),
            }),
        }
    }
}

#[cfg(test)]
mod tests;
