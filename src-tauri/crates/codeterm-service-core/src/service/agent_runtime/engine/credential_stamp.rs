use crate::service::ServiceContext;
use codeterm_plugin::provider_account::{storage::AccountSettingsFile, InvocationContext};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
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
    Settings(Settings),
}

/// The account settings in a file other programs rewrite all the time: only their own values count.
#[derive(Clone)]
struct Settings {
    keys: Arc<[String]>,
    read_at: Option<(u64, u128)>,
    digest: Option<[u8; 32]>,
}

impl PartialEq for Settings {
    fn eq(&self, other: &Self) -> bool {
        self.digest == other.digest
    }
}

impl Eq for Settings {}

impl std::fmt::Debug for Settings {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:?}", self.digest)
    }
}

fn digest(text: &str) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(text.as_bytes()).into()
}

impl Settings {
    fn read(path: &Path, keys: Arc<[String]>, before: Option<&Self>) -> Self {
        let read_at = match file_metadata(path) {
            CredentialFile::Present { len, modified } => Some((len, modified)),
            CredentialFile::Missing => {
                return Self {
                    keys,
                    read_at: None,
                    digest: None,
                }
            }
            _ => None,
        };
        let unchanged = before.filter(|before| read_at.is_some() && before.read_at == read_at);
        if let Some(before) = unchanged {
            return before.clone();
        }
        let parse = || serde_json::from_slice::<serde_json::Value>(&std::fs::read(path).ok()?).ok();
        // Unreadable twice counts as a change, so the account is checked instead of assumed.
        let Some(values) = parse().or_else(parse) else {
            return Self {
                keys,
                read_at: None,
                digest: Some(digest(&format!("{read_at:?}"))),
            };
        };
        let chosen: Vec<_> = keys
            .iter()
            .map(|key| values.pointer(&format!("/{}", key.replace('.', "/"))))
            .collect();
        let set = chosen.iter().any(Option::is_some);
        Self {
            read_at,
            digest: set.then(|| digest(&serde_json::json!(chosen).to_string())),
            keys,
        }
    }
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
                .map(|(path, file)| match file {
                    CredentialFile::Settings(before) => {
                        let now = Settings::read(path, before.keys.clone(), Some(before));
                        (path.clone(), CredentialFile::Settings(now))
                    }
                    _ => snapshot(path.clone()),
                })
                .collect(),
        )
    }

    fn watch_settings<'a>(
        &mut self,
        folder: &Path,
        files: impl Iterator<Item = &'a AccountSettingsFile>,
    ) {
        self.0.extend(files.map(|settings| {
            let path = folder.join(&settings.file);
            let read = Settings::read(&path, settings.keys.clone().into(), None);
            (path, CredentialFile::Settings(read))
        }));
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
    project: Option<&str>,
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
    let mut stamp = stamp_in(&home, &capability.credential_files);
    let (in_project, in_home): (Vec<_>, Vec<_>) = capability
        .account_settings
        .iter()
        .partition(|settings| settings.project);
    // Without a folder of its own, the CLI keeps some of these beside its usual folder.
    let chosen_home =
        std::env::var_os(&capability.home_environment).is_some_and(|value| !value.is_empty());
    let beside = home
        .parent()
        .filter(|_| invocation.is_none() && !chosen_home);
    for folder in std::iter::once(home.as_path()).chain(beside) {
        stamp.watch_settings(folder, in_home.iter().copied());
    }
    if let Some(project) = project {
        stamp.watch_settings(Path::new(project), in_project.into_iter());
    }
    Some(stamp)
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
    let project = session.context.lock().cwd.clone();
    let current = codeterm_plugin::js_runtime::spawn_blocking(move || {
        capture(&owner, &provider, invocation.as_deref(), Some(&project))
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
