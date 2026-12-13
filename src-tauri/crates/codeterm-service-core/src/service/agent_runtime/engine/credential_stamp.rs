use crate::service::ServiceContext;
use codeterm_plugin::provider_account::InvocationContext;
use std::{
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::service::agent_runtime) struct CredentialStamp(Vec<(PathBuf, CredentialFile)>);

#[derive(Clone, Debug, PartialEq, Eq)]
enum CredentialFile {
    Missing,
    Present { len: u64, modified: u128 },
    Unavailable,
    Temporary,
}

impl CredentialStamp {
    #[cfg(test)]
    pub(in crate::service::agent_runtime) fn for_test(path: PathBuf) -> Self {
        Self(vec![snapshot(path)])
    }

    pub(in crate::service::agent_runtime) fn current(&self) -> Self {
        Self(
            self.0
                .iter()
                .map(|(path, _)| snapshot(path.clone()))
                .collect(),
        )
    }

    pub(in crate::service::agent_runtime) fn permits_refresh_to(&self, current: &Self) -> bool {
        self.0.len() == current.0.len()
            && self
                .0
                .iter()
                .zip(&current.0)
                .all(|((old_path, old), (path, new))| {
                    old_path == path
                        && (matches!(
                            (old, new),
                            (CredentialFile::Missing, CredentialFile::Missing)
                        ) || matches!(
                            (old, new),
                            (
                                CredentialFile::Present { .. },
                                CredentialFile::Present { .. }
                            )
                        ))
                })
    }

    pub(in crate::service::agent_runtime) fn lost_required_file(&self, current: &Self) -> bool {
        self.0
            .iter()
            .zip(&current.0)
            .any(|((old_path, old), (path, new))| {
                old_path == path
                    && matches!(
                        (old, new),
                        (CredentialFile::Present { .. }, CredentialFile::Missing)
                    )
            })
    }

    pub(in crate::service::agent_runtime) fn temporarily_unavailable(&self) -> bool {
        self.0
            .iter()
            .any(|(_, file)| matches!(file, CredentialFile::Temporary))
    }

    pub(in crate::service::agent_runtime) fn matches_usable(&self, current: &Self) -> bool {
        self == current
            && self.0.iter().all(|(_, state)| {
                !matches!(
                    state,
                    CredentialFile::Unavailable | CredentialFile::Temporary
                )
            })
    }

    #[cfg(test)]
    fn still_current(&self) -> bool {
        self.matches_usable(&self.current())
    }
}

pub(super) fn capture(
    svc: &ServiceContext,
    provider: &str,
    invocation: Option<&InvocationContext>,
) -> Option<CredentialStamp> {
    let capability = svc
        .agent_registry
        .with_provider(provider, |adapter| adapter.account_capability())
        .flatten()?;
    if capability.credential_files.is_empty() {
        return None;
    }
    let home = match invocation {
        Some(context) => context
            .environment_entries()
            .find(|(name, _)| *name == capability.home_environment)
            .and_then(|(_, value)| value.map(PathBuf::from))?,
        None => PathBuf::from(
            crate::service::provider_accounts::usual_home_for_login(&capability).ok()?,
        ),
    };
    Some(stamp_in(&home, &capability.credential_files))
}

pub(in crate::service::agent_runtime) async fn changed(
    svc: &ServiceContext,
    session: &super::Session,
) -> bool {
    let Some(previous) = session.credential_stamp.lock().clone() else {
        return false;
    };
    let owner = svc.clone();
    let provider = session.provider.clone();
    let invocation = session.invocation.lock().clone();
    let current = codeterm_plugin::js_runtime::spawn_blocking(move || {
        capture(&owner, &provider, invocation.as_deref())
    })
    .await
    .ok()
    .flatten();
    current.is_some_and(|current| current != previous)
}

fn stamp_in(home: &Path, files: &[String]) -> CredentialStamp {
    CredentialStamp(files.iter().map(|name| snapshot(home.join(name))).collect())
}

fn snapshot(path: PathBuf) -> (PathBuf, CredentialFile) {
    let state = file_metadata(&path);
    (path, state)
}

fn file_metadata(path: &Path) -> CredentialFile {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            let modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok());
            match modified {
                Some(time) => CredentialFile::Present {
                    len: meta.len(),
                    modified: time.as_nanos(),
                },
                None => CredentialFile::Unavailable,
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => CredentialFile::Missing,
        Err(err) if transient_metadata_error(&err) => CredentialFile::Temporary,
        _ => CredentialFile::Unavailable,
    }
}

fn transient_metadata_error(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::Interrupted
            | std::io::ErrorKind::WouldBlock
            | std::io::ErrorKind::TimedOut
    ) || cfg!(windows) && matches!(err.raw_os_error(), Some(32 | 33))
}

#[cfg(test)]
mod tests;
