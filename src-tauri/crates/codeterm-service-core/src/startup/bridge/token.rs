//! Host-local Telegram bot token storage and one-time startup migration.
//!
//! The Telegram bot token is always stored in `<data_dir>/.secrets` under
//! `domios.bridge:telegram_bot_token` (same owner-only file as
//! `domios.instance:api_token`), independently of the configured secret
//! backend so bridge startup is instant and offline.

use std::fmt;
use std::path::{Path, PathBuf};

use codeterm_util::secret_file::{SecretFile, SecretFileError};

use crate::secrets::{SecretError, SecretRef, SecretStore, SecretString, SecretValue};
use crate::service::ServiceContext;

pub const TELEGRAM_SECRET_NAME: &str = "telegram_bot_token";
pub const TELEGRAM_HOST_SECRET_SERVICE: &str = "domios.bridge";
pub const TELEGRAM_HOST_SECRET_ACCOUNT: &str = TELEGRAM_SECRET_NAME;
pub const TELEGRAM_HOST_SECRET_ITEM_ID: &str = "host:domios.bridge:telegram_bot_token";
const TELEGRAM_MIGRATION_MARKER: &str = "migration:telegram_bot_token";

pub const TELEGRAM_MISSING_TOKEN_ERROR: &str =
    "No Telegram bot token. Add it with `domios secret request --target vault:telegram_bot_token --kind token`.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelegramTokenError {
    Missing,
    Store(String),
}

impl fmt::Display for TelegramTokenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => f.write_str(TELEGRAM_MISSING_TOKEN_ERROR),
            Self::Store(reason) => write!(f, "Cannot read Telegram bot token: {reason}"),
        }
    }
}

impl std::error::Error for TelegramTokenError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TelegramTokenSource {
    HostSlot,
    MigratedLegacyFile,
    LegacyFileFallback,
    MigratedBackend,
    BackendFallback,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTelegramToken {
    pub token: String,
    pub source: TelegramTokenSource,
}

pub fn is_telegram_host_secret_slot(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.eq_ignore_ascii_case(TELEGRAM_SECRET_NAME)
        || trimmed.eq_ignore_ascii_case(TELEGRAM_HOST_SECRET_ITEM_ID)
}

/// Legacy plaintext token path previously returned by `bridge::telegram::token_path`.
pub fn legacy_telegram_token_path(data_root: &Path) -> PathBuf {
    data_root.join("secrets").join("telegram.token")
}

fn telegram_host_secret_ref() -> SecretRef {
    SecretRef {
        item_id: TELEGRAM_HOST_SECRET_ITEM_ID.to_string(),
        name: TELEGRAM_SECRET_NAME.to_string(),
        folder: None,
        organization: None,
        collection: None,
        last_modified: None,
    }
}

fn host_store(data_root: &Path) -> Result<SecretFile, TelegramTokenError> {
    let path = data_root.join(".secrets");
    if std::fs::metadata(&path).is_ok_and(|metadata| !metadata.is_file()) {
        return Err(TelegramTokenError::Store(format!(
            "host secret path {} must resolve to a regular file",
            path.display()
        )));
    }
    let file = SecretFile::new_at(data_root, TELEGRAM_HOST_SECRET_SERVICE);
    if file.is_available() {
        Ok(file)
    } else {
        Err(TelegramTokenError::Store(
            file.availability_reason()
                .unwrap_or("host secret store is unavailable")
                .to_string(),
        ))
    }
}

pub fn read_telegram_host_token_at(data_root: &Path) -> Result<Option<String>, TelegramTokenError> {
    match host_store(data_root)?.get(TELEGRAM_HOST_SECRET_ACCOUNT) {
        Ok(raw) => {
            let token = raw.trim().to_string();
            if token.is_empty() {
                Ok(None)
            } else {
                Ok(Some(token))
            }
        }
        Err(SecretFileError::NotFound) => Ok(None),
        Err(error) => Err(TelegramTokenError::Store(error.to_string())),
    }
}

pub fn has_telegram_host_token_at(data_root: &Path) -> bool {
    matches!(read_telegram_host_token_at(data_root), Ok(Some(_)))
}

pub fn has_telegram_host_token(svc: &ServiceContext) -> bool {
    has_telegram_host_token_at(svc.data_dir())
}

fn save_and_verify_telegram_host_token_at(
    data_root: &Path,
    value: &str,
) -> Result<(), TelegramTokenError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(TelegramTokenError::Missing);
    }
    let file = host_store(data_root)?;
    file.set(TELEGRAM_HOST_SECRET_ACCOUNT, trimmed)
        .map_err(|error| TelegramTokenError::Store(error.to_string()))?;
    // Reopen a fresh SecretFile so readback bypasses the in-memory write shadow
    // and confirms the token actually persisted to disk.
    let readback = host_store(data_root)?
        .get(TELEGRAM_HOST_SECRET_ACCOUNT)
        .map_err(|error| TelegramTokenError::Store(format!("readback failed: {error}")))?;
    if readback != trimmed {
        return Err(TelegramTokenError::Store(
            "host secret store readback mismatch".to_string(),
        ));
    }
    let _ = file.set(TELEGRAM_MIGRATION_MARKER, "done");
    Ok(())
}

pub fn save_telegram_host_token_at(
    data_root: &Path,
    value: &str,
    overwrite: bool,
) -> Result<SecretRef, SecretError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(SecretError::BadRequest {
            message: "value must not be empty".to_string(),
        });
    }
    if !overwrite {
        match read_telegram_host_token_at(data_root) {
            Ok(Some(_)) => return Err(SecretError::AlreadyExists),
            Ok(None) => {}
            Err(error) => {
                return Err(SecretError::Backend {
                    message: error.to_string(),
                });
            }
        }
    }
    save_and_verify_telegram_host_token_at(data_root, trimmed).map_err(|error| {
        SecretError::Backend {
            message: error.to_string(),
        }
    })?;
    Ok(telegram_host_secret_ref())
}

pub fn get_telegram_host_secret_ref_at(data_root: &Path) -> Result<SecretRef, SecretError> {
    match read_telegram_host_token_at(data_root) {
        Ok(Some(_)) => Ok(telegram_host_secret_ref()),
        Ok(None) => Err(SecretError::NotFound),
        Err(error) => Err(SecretError::Backend {
            message: error.to_string(),
        }),
    }
}

pub fn get_telegram_host_secret_value_at(data_root: &Path) -> Result<SecretValue, SecretError> {
    match read_telegram_host_token_at(data_root) {
        Ok(Some(token)) => Ok(SecretValue {
            item_id: TELEGRAM_HOST_SECRET_ITEM_ID.to_string(),
            name: TELEGRAM_SECRET_NAME.to_string(),
            value: SecretString::from(token),
            notes: Some("Host-local Telegram bot bridge token".to_string()),
        }),
        Ok(None) => Err(SecretError::NotFound),
        Err(error) => Err(SecretError::Backend {
            message: error.to_string(),
        }),
    }
}

pub fn delete_telegram_host_token_at(data_root: &Path) -> Result<(), SecretError> {
    let existed = match read_telegram_host_token_at(data_root) {
        Ok(Some(_)) => true,
        Ok(None) => false,
        Err(error) => {
            return Err(SecretError::Backend {
                message: error.to_string(),
            });
        }
    };
    if !existed {
        return Err(SecretError::NotFound);
    }
    let file = host_store(data_root).map_err(|error| SecretError::Backend {
        message: error.to_string(),
    })?;
    // Mark migration complete before deleting so an old copy left in a remote
    // backend (e.g. Bitwarden) is not silently re-imported on next start.
    let _ = file.set(TELEGRAM_MIGRATION_MARKER, "done");
    file.delete(TELEGRAM_HOST_SECRET_ACCOUNT)
        .map_err(|error| SecretError::Backend {
            message: error.to_string(),
        })
}

fn read_legacy_token_file(data_root: &Path) -> Option<String> {
    std::fs::read_to_string(legacy_telegram_token_path(data_root))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn is_backend_migration_done(data_root: &Path) -> bool {
    host_store(data_root)
        .ok()
        .and_then(|file| file.has(TELEGRAM_MIGRATION_MARKER).ok())
        .unwrap_or(false)
}

enum LocalResolution {
    Resolved(ResolvedTelegramToken),
    CheckBackend {
        host_read_error: Option<TelegramTokenError>,
        backend_migration_done: bool,
    },
}

fn resolve_local_steps_with<F>(data_root: &Path, persist_slot: &F) -> LocalResolution
where
    F: Fn(&Path, &str) -> Result<(), TelegramTokenError>,
{
    let host_read_error = match read_telegram_host_token_at(data_root) {
        Ok(Some(token)) => {
            return LocalResolution::Resolved(ResolvedTelegramToken {
                token,
                source: TelegramTokenSource::HostSlot,
            });
        }
        Ok(None) => None,
        Err(error) => Some(error),
    };

    if let Some(legacy_token) = read_legacy_token_file(data_root) {
        match persist_slot(data_root, &legacy_token) {
            Ok(()) => {
                let legacy_path = legacy_telegram_token_path(data_root);
                match std::fs::remove_file(&legacy_path) {
                    Ok(()) => {
                        log::info!(
                            "[bridge] migrated Telegram bot token from legacy token file to host secret store"
                        );
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        log::info!(
                            "[bridge] migrated Telegram bot token from legacy token file to host secret store"
                        );
                    }
                    Err(error) => {
                        log::warn!(
                            "[bridge] migrated Telegram bot token from legacy token file to host secret store, but could not remove {}: {error}",
                            legacy_path.display()
                        );
                    }
                }
                return LocalResolution::Resolved(ResolvedTelegramToken {
                    token: legacy_token,
                    source: TelegramTokenSource::MigratedLegacyFile,
                });
            }
            Err(error) => {
                log::warn!(
                    "[bridge] failed to migrate Telegram bot token from legacy token file to host secret store; keeping legacy file for this start ({error})"
                );
                return LocalResolution::Resolved(ResolvedTelegramToken {
                    token: legacy_token,
                    source: TelegramTokenSource::LegacyFileFallback,
                });
            }
        }
    }

    LocalResolution::CheckBackend {
        host_read_error,
        backend_migration_done: is_backend_migration_done(data_root),
    }
}

/// Resolve the Telegram bot token in strict 4-step order:
/// 1. Host-local slot (`<data_dir>/.secrets` `domios.bridge:telegram_bot_token`).
/// 2. Legacy `<data_dir>/secrets/telegram.token` (import, verify readback, delete;
///    keep file and still use token for this start if slot write fails).
/// 3. Configured secret backend (copy into host-local slot once).
/// 4. Clear missing-token error (or host `.secrets` store error if unreadable).
pub async fn resolve_or_migrate_telegram_token_at(
    data_root: &Path,
    backend: &dyn SecretStore,
) -> Result<ResolvedTelegramToken, TelegramTokenError> {
    let dir = data_root.to_path_buf();
    let local = tokio::task::spawn_blocking(move || {
        resolve_local_steps_with(&dir, &save_and_verify_telegram_host_token_at)
    })
    .await
    .map_err(|error| TelegramTokenError::Store(format!("host secret task failed: {error}")))?;

    let (host_read_error, backend_migration_done) = match local {
        LocalResolution::Resolved(resolved) => return Ok(resolved),
        LocalResolution::CheckBackend {
            host_read_error,
            backend_migration_done,
        } => (host_read_error, backend_migration_done),
    };

    if !backend_migration_done {
        match backend.get(TELEGRAM_SECRET_NAME).await {
            Ok(secret) => {
                let token = secret.value.expose_secret().trim().to_string();
                if !token.is_empty() {
                    let dir = data_root.to_path_buf();
                    let to_save = token.clone();
                    let persisted = tokio::task::spawn_blocking(move || {
                        save_and_verify_telegram_host_token_at(&dir, &to_save)
                    })
                    .await
                    .map_err(|error| {
                        TelegramTokenError::Store(format!("host secret task failed: {error}"))
                    })
                    .and_then(|res| res);
                    return match persisted {
                        Ok(()) => {
                            log::info!(
                                "[bridge] migrated Telegram bot token from secret store backend to host secret store"
                            );
                            Ok(ResolvedTelegramToken {
                                token,
                                source: TelegramTokenSource::MigratedBackend,
                            })
                        }
                        Err(error) => {
                            log::warn!(
                                "[bridge] failed to persist migrated Telegram bot token from secret store backend to host secret store; using backend token for this start ({error})"
                            );
                            Ok(ResolvedTelegramToken {
                                token,
                                source: TelegramTokenSource::BackendFallback,
                            })
                        }
                    };
                }
            }
            Err(SecretError::NotFound) => {}
            Err(error) => {
                log::debug!(
                    "[bridge] skipping secret backend migration check for Telegram bot token: {error}"
                );
            }
        }
    }

    if let Some(error) = host_read_error {
        return Err(error);
    }
    Err(TelegramTokenError::Missing)
}

#[cfg(test)]
pub(super) async fn resolve_or_migrate_telegram_token_with<F>(
    data_root: &Path,
    backend: &dyn SecretStore,
    persist_slot: F,
) -> Result<ResolvedTelegramToken, TelegramTokenError>
where
    F: Fn(&Path, &str) -> Result<(), TelegramTokenError>,
{
    let (host_read_error, backend_migration_done) =
        match resolve_local_steps_with(data_root, &persist_slot) {
            LocalResolution::Resolved(resolved) => return Ok(resolved),
            LocalResolution::CheckBackend {
                host_read_error,
                backend_migration_done,
            } => (host_read_error, backend_migration_done),
        };

    if !backend_migration_done {
        if let Ok(secret) = backend.get(TELEGRAM_SECRET_NAME).await {
            let token = secret.value.expose_secret().trim().to_string();
            if !token.is_empty() {
                return match persist_slot(data_root, &token) {
                    Ok(()) => Ok(ResolvedTelegramToken {
                        token,
                        source: TelegramTokenSource::MigratedBackend,
                    }),
                    Err(_) => Ok(ResolvedTelegramToken {
                        token,
                        source: TelegramTokenSource::BackendFallback,
                    }),
                };
            }
        }
    }

    if let Some(error) = host_read_error {
        return Err(error);
    }
    Err(TelegramTokenError::Missing)
}

pub async fn resolve_telegram_token(svc: &ServiceContext) -> Result<String, TelegramTokenError> {
    let store = svc.secrets.read().await.clone();
    resolve_or_migrate_telegram_token_at(svc.data_dir(), store.as_ref())
        .await
        .map(|resolved| resolved.token)
}
