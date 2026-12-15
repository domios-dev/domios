use serde::{Deserialize, Serialize};
use std::path::Path;

pub use codeterm_types::config::provider_accounts::AccountIdentity;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AccountCapability {
    pub home_environment: String,
    pub default_home: String,
    pub secret_environment: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_environment: Vec<String>,
    pub isolated_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credential_files: Vec<String>,
    /// Settings beside the credentials that decide the account, as file name and dotted keys.
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub account_settings: Vec<AccountSettingsFile>,
    // Provisioning consumes this host-only manifest field.
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub onboarding_flag: Option<AccountOnboardingFlag>,
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub process_registry_directory: Option<String>,
    pub shared_paths: Vec<SharedStoragePath>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_index_paths: Vec<String>,
    pub continuation: AccountContinuation,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountSettingsFile {
    pub file: String,
    pub keys: Vec<String>,
    /// Read in the folder the agent works in instead of the account folder.
    #[serde(default)]
    pub project: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountOnboardingFlag {
    file: String,
    key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SharedStoragePath {
    pub path: String,
    pub kind: StoragePathKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_environment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<StorageConfiguration>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StorageConfiguration {
    pub file: String,
    pub format: StorageConfigurationFormat,
    pub key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum StorageConfigurationFormat {
    Toml,
    Json,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum StoragePathKind {
    Directory,
    File,
    VersionedSqlite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum AccountContinuation {
    Unverified,
    Unsupported,
    Proven,
}

impl AccountCapability {
    pub fn validate(&self) -> Result<(), String> {
        let variable = |value: &str| !value.is_empty() && !value.contains(['=', '\0']);
        let relative = |value: &str| {
            !value.is_empty()
                && !value.starts_with(['/', '\\'])
                && !value.split(['/', '\\']).any(|part| {
                    part == ".." || part == "." || part.contains(':') || part.contains('\0')
                })
        };
        if !variable(&self.home_environment)
            || self.default_home.is_empty()
            || self.secret_environment.contains(&self.home_environment)
            || self.excluded_environment.contains(&self.home_environment)
            || self.isolated_paths.len() > 64
            || self.credential_files.len() > 16
            || self.credential_files.iter().any(|path| {
                !relative(path) || path.contains(['/', '\\']) || !self.isolated_paths.contains(path)
            })
            || self.account_settings.len() > 8
            || self.account_settings.iter().any(|settings| {
                !relative(&settings.file)
                    || (!settings.project && settings.file.contains(['/', '\\']))
                    || settings.keys.is_empty()
                    || settings.keys.len() > 32
            })
            || self.onboarding_flag.as_ref().is_some_and(|flag| {
                !relative(&flag.file)
                    || flag.file.contains(['/', '\\'])
                    || !flag.file.ends_with(".json")
                    || !self.isolated_paths.contains(&flag.file)
                    || self
                        .credential_files
                        .iter()
                        .any(|path| path.eq_ignore_ascii_case(&flag.file))
                    || flag.key.is_empty()
                    || flag.key.len() > 64
                    || !flag
                        .key
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            })
            || self
                .process_registry_directory
                .as_ref()
                .is_some_and(|path| {
                    !relative(path)
                        || path.contains(['/', '\\'])
                        || self
                            .isolated_paths
                            .iter()
                            .any(|isolated| isolated.eq_ignore_ascii_case(path))
                        || self.shared_paths.iter().any(|shared| {
                            shared
                                .path
                                .split(['/', '\\'])
                                .next()
                                .is_some_and(|part| part.eq_ignore_ascii_case(path))
                        })
                })
            || self.shared_paths.len() > 64
            || self.shared_index_paths.len() > 64
            || self.secret_environment.len() > 64
            || self.excluded_environment.len() > 64
            || self
                .secret_environment
                .iter()
                .chain(&self.excluded_environment)
                .any(|value| !variable(value))
            || self.isolated_paths.iter().any(|path| !relative(path))
            || self.shared_index_paths.iter().any(|path| !relative(path))
            || self.shared_paths.iter().any(|path| {
                !relative(&path.path)
                    || path
                        .root_environment
                        .as_ref()
                        .is_some_and(|value| !variable(value))
                    || path.configuration.as_ref().is_some_and(|config| {
                        !relative(&config.file)
                            || config.key.is_empty()
                            || config.key.contains('\0')
                    })
            })
        {
            return Err("invalid provider account storage declaration".into());
        }
        Ok(())
    }

    pub fn seed_named_onboarding(&self, home: &Path) -> Option<crate::provider::PreTrustOutcome> {
        let flag = self.onboarding_flag.as_ref()?;
        Some(crate::json_boolean_record::seed_true(
            &home.join(&flag.file),
            std::slice::from_ref(&flag.key),
        ))
    }

    pub fn resolved_default_home(&self) -> Option<std::path::PathBuf> {
        if let Ok(env_root) = std::env::var(&self.home_environment) {
            let trimmed = env_root.trim();
            if !trimmed.is_empty() {
                return Some(std::path::PathBuf::from(trimmed));
            }
        }
        if let Some(rest) = self.default_home.strip_prefix("~/") {
            return dirs::home_dir().map(|home| home.join(rest));
        }
        if self.default_home == "~" {
            return dirs::home_dir();
        }
        Some(std::path::PathBuf::from(&self.default_home))
    }

    /// The one file the CLI itself reads: below a redirected home, else a dotfile beside the default home.
    pub(super) fn onboarding_record(&self) -> Option<std::path::PathBuf> {
        let file = &self.onboarding_flag.as_ref()?.file;
        let redirected = std::env::var(&self.home_environment)
            .ok()
            .filter(|root| !root.trim().is_empty());
        if redirected.is_none() && file.starts_with('.') {
            return dirs::home_dir().map(|home| home.join(file));
        }
        self.resolved_default_home().map(|home| home.join(file))
    }

    pub fn is_default_onboarding_completed(&self) -> bool {
        self.onboarding_flag
            .as_ref()
            .zip(self.onboarding_record())
            .is_some_and(|(flag, path)| {
                std::fs::read_to_string(path)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                    .and_then(|doc| doc.get(&flag.key)?.as_bool())
                    == Some(true)
            })
    }

    pub fn record_default_onboarding(&self) -> Result<(), String> {
        use crate::provider::PreTrustOutcome;
        let Some(flag) = self.onboarding_flag.as_ref() else {
            return Ok(());
        };
        let path = self
            .onboarding_record()
            .ok_or("Provider onboarding configuration path is unavailable")?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create provider config directory: {err}"))?;
        }
        // A dotfile manager may link this file: write the real one and keep the link.
        let path = std::fs::canonicalize(&path).unwrap_or(path);
        match crate::json_boolean_record::seed_true(&path, std::slice::from_ref(&flag.key)) {
            PreTrustOutcome::Granted | PreTrustOutcome::AlreadyTrusted => Ok(()),
            PreTrustOutcome::Skipped(reason) | PreTrustOutcome::Failed(reason) => {
                Err(format!("{}: {reason}", path.display()))
            }
        }
    }
}
