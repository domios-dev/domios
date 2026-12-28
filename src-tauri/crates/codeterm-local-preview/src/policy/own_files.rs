use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::{below, denial_key, is_domios_instance_dir, within};
use crate::html_preview::{checked_path, resolve_local_path};

mod names;
use names::{
    is_agent_checkout_home, is_sensitive, secret_folder, SecretFolder, PRIVATE_HOME_FOLDERS,
};

pub(super) fn owner_sensitive(path: &str) -> bool {
    let path = format!("/{}/", path.trim_matches('/').to_ascii_lowercase());
    is_sensitive(path.trim_matches('/'), None)
        || PRIVATE_HOME_FOLDERS
            .iter()
            .any(|folder| path.contains(&format!("/{}/", folder.to_ascii_lowercase())))
        || OWNER_PROFILE_FOLDERS.iter().any(|folder| {
            if let Some(prefix) = folder.strip_suffix('*') {
                path.contains(&format!("/{prefix}"))
            } else {
                path.contains(&format!("/{folder}/"))
            }
        })
}

const OWNER_PROFILE_FOLDERS: &[&str] = &[
    "appdata/roaming/mozilla",
    "appdata/local/mozilla",
    "appdata/roaming/thunderbird",
    "appdata/local/chromium",
    "appdata/local/bravesoftware",
    "appdata/roaming/bravesoftware",
    "appdata/roaming/opera software",
    "appdata/local/opera software",
    "appdata/local/vivaldi",
    "appdata/local/thebrowsercompany",
    "appdata/local/packages/thebrowsercompany.arc*",
    "appdata/roaming/apple computer/safari",
    "appdata/roaming/bitwarden",
    "appdata/roaming/keepass",
    "appdata/roaming/keepassxc",
    "appdata/local/1password",
    "appdata/roaming/1password",
    "appdata/roaming/enpass",
    "appdata/roaming/dashlane",
    "appdata/local/nordpass",
    "appdata/roaming/proton pass",
    "appdata/local/roboform",
    "library/application support/chromium",
    "library/application support/microsoft edge",
    "library/application support/firefox",
    "library/application support/bravesoftware",
    "library/application support/opera",
    "library/application support/com.operasoftware.opera",
    "library/application support/vivaldi",
    "library/application support/arc",
    "library/application support/thunderbird",
    "library/safari",
    "library/containers/com.apple.safari",
    "library/application support/bitwarden",
    "library/containers/com.bitwarden.desktop",
    "library/application support/1password",
    "library/group containers/2bua8c4s2c.com.1password",
    "library/application support/keepassxc",
    "library/application support/enpass",
    "library/application support/dashlane",
    "library/application support/nordpass",
    "library/application support/proton pass",
    ".local/share/kwalletd",
    ".local/share/keepassxc",
    ".local/share/bitwarden",
    ".local/share/enpass",
    ".local/share/1password",
    ".var/app/com.bitwarden.desktop",
    ".var/app/org.keepassxc.keepassxc",
];

/// A folder whose files open without a chat reference.
pub(super) struct OwnFolder {
    root: PathBuf,
    root_key: String,
    /// Other spellings a request may use, so foreign paths never reach the disk.
    spelled: Vec<String>,
    denied: Vec<String>,
    secret: Option<SecretFolder>,
}

impl OwnFolder {
    pub fn admits_owner(&self, requested: &Path, canonical: Option<&Path>) -> bool {
        self.admits(requested, canonical)
            && std::iter::once(requested).chain(canonical).all(|path| {
                let key = denial_key(path);
                std::iter::once(&self.root_key)
                    .chain(&self.spelled)
                    .filter_map(|root| below(&key, root))
                    .any(|relative| !owner_sensitive(relative))
            })
    }

    pub fn new(root: PathBuf, spellings: &[&Path], denied: Vec<String>) -> Self {
        let root_key = denial_key(&root);
        Self {
            spelled: spellings
                .iter()
                .filter_map(|path| checked_path(&path.to_string_lossy()).ok())
                .map(|path| denial_key(&path))
                .collect(),
            secret: secret_folder(&root_key),
            root,
            root_key,
            denied,
        }
    }

    pub fn admits(&self, requested: &Path, canonical: Option<&Path>) -> bool {
        let key = denial_key(requested);
        let named_inside = std::iter::once(&self.root_key)
            .chain(&self.spelled)
            .filter_map(|root| below(&key, root))
            .any(|relative| !is_sensitive(relative, self.secret));
        if !named_inside || self.is_denied(&key) {
            return false;
        }
        if let Some(path) = canonical {
            return self.holds(path);
        }
        match resolve_local_path(requested) {
            Ok(path) => self.holds(&path),
            Err(error) => error.kind() == ErrorKind::NotFound && self.lacks(requested),
        }
    }

    /// The same file under the resolved folder, so a link above the folder is not taken for a link
    /// inside it. A network folder keeps the drive letter, the only local name it has.
    pub fn locate(&self, requested: &Path) -> Option<PathBuf> {
        let key = denial_key(requested);
        if is_network(&self.root) || below(&key, &self.root_key).is_some() {
            return None;
        }
        let relative = self.spelled.iter().find_map(|root| below(&key, root))?;
        let depth = relative.split('/').filter(|part| !part.is_empty()).count();
        let mut names: Vec<_> = requested.components().rev().take(depth).collect();
        names.reverse();
        let root = self.root.to_string_lossy();
        let mut located = PathBuf::from(root.strip_prefix(r"\\?\").unwrap_or(&root));
        located.extend(names);
        Some(located)
    }

    fn holds(&self, resolved: &Path) -> bool {
        let key = denial_key(resolved);
        below(&key, &self.root_key).is_some_and(|relative| !is_sensitive(relative, self.secret))
            && !self.is_denied(&key)
    }

    fn is_denied(&self, key: &str) -> bool {
        self.denied.iter().any(|root| within(key, root))
    }

    /// Lets the open report a missing file, but only where its absence reveals nothing private.
    fn lacks(&self, requested: &Path) -> bool {
        for ancestor in requested.ancestors().skip(1) {
            let resolved = match resolve_local_path(ancestor) {
                Ok(resolved) => resolved,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(_) => return false,
            };
            let Ok(rest) = requested.strip_prefix(ancestor) else {
                return false;
            };
            // `SECRET~1` would tell whether a long secret name exists.
            return !rest.to_string_lossy().contains('~') && self.holds(&resolved.join(rest));
        }
        false
    }
}

/// Whether a working directory may open its files unnamed. A shell `cd` can move it anywhere, so
/// volume roots, the home folder and anything above it, and private folders get no such right.
pub(super) fn is_grantable(
    root: &Path,
    spelled: &Path,
    private: &[String],
    homes: &[(String, String)],
) -> bool {
    let places = private_places(homes);
    !is_volume_root(root)
        && [root, spelled].iter().all(|path| {
            let key = denial_key(path);
            !homes
                .iter()
                .any(|(home, canonical)| within(home, &key) || within(canonical, &key))
                && private.iter().all(|root| {
                    !within(&key, root) || below(&key, root).is_some_and(in_provisioned_workspace)
                })
                && places
                    .iter()
                    .all(|place| !within(&key, place) || is_agent_checkout(&key, place))
                && !is_private_anywhere(&key)
        })
}

/// A share mapped to a drive letter is an ordinary project root; a local volume is not, nor is a
/// hidden share (`C$`, `ADMIN$`).
fn is_volume_root(root: &Path) -> bool {
    let key = denial_key(root);
    let share = key.trim_end_matches('/').rsplit('/').next();
    root.parent().is_none() && (!is_network(root) || share.is_some_and(|name| name.ends_with('$')))
}

#[cfg(windows)]
fn is_network(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    matches!(path.components().next(), Some(Component::Prefix(prefix))
        if matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..)))
}

#[cfg(not(windows))]
fn is_network(_: &Path) -> bool {
    false
}

fn in_provisioned_workspace(relative: &str) -> bool {
    relative
        .strip_prefix("provisioned-workspaces/")
        .is_some_and(|workspace| !workspace.is_empty())
}

/// Agents keep ordinary project checkouts under their own private homes.
fn is_agent_checkout(key: &str, place: &str) -> bool {
    is_agent_checkout_home(place)
        && below(key, place)
            .and_then(|relative| relative.strip_prefix("worktrees/"))
            .is_some_and(|checkout| !checkout.is_empty())
}

pub(super) fn private_places(homes: &[(String, String)]) -> Vec<String> {
    homes
        .iter()
        .flat_map(|(home, canonical)| [home, canonical])
        .flat_map(|home| {
            PRIVATE_HOME_FOLDERS.iter().map(move |folder| {
                denial_key(Path::new(&format!(
                    "{}/{folder}",
                    home.trim_end_matches('/')
                )))
            })
        })
        .collect()
}

/// Git and Domios folders hold credentials and state wherever they are.
fn is_private_anywhere(key: &str) -> bool {
    let names: Vec<_> = key.split('/').collect();
    names.iter().enumerate().any(|(index, name)| {
        if !is_domios_instance_dir(name) {
            return name.eq_ignore_ascii_case(".git");
        }
        let workspace = names.get(index + 1) == Some(&"provisioned-workspaces")
            && names.get(index + 2).is_some_and(|name| !name.is_empty());
        !workspace
    })
}

#[cfg(test)]
mod tests;
