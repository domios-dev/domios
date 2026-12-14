use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::{below, denial_key, is_domios_instance_dir, secret_component, within};
use crate::html_preview::checked_path;

/// A folder whose files open without a chat reference.
pub(super) struct OwnFolder {
    root: PathBuf,
    /// Every spelling a request may use for the folder, so foreign paths never reach the disk.
    keys: Vec<String>,
    denied: Vec<String>,
}

impl OwnFolder {
    pub fn new(root: PathBuf, spellings: &[&Path], denied: Vec<String>) -> Self {
        let mut keys = vec![denial_key(&root)];
        keys.extend(
            spellings
                .iter()
                .filter_map(|path| checked_path(&path.to_string_lossy()).ok())
                .map(|path| denial_key(&path)),
        );
        Self { root, keys, denied }
    }

    pub fn admits(&self, requested: &Path, canonical: Option<&Path>) -> bool {
        let key = denial_key(requested);
        let named_inside = self
            .keys
            .iter()
            .filter_map(|root| below(&key, root))
            .any(|relative| !relative.split('/').any(sensitive_name));
        if !named_inside || self.denied.iter().any(|root| within(&key, root)) {
            return false;
        }
        if let Some(path) = canonical {
            return self.holds(path);
        }
        match requested.canonicalize() {
            Ok(path) => self.holds(&path),
            Err(error) => error.kind() == ErrorKind::NotFound && self.lacks(requested),
        }
    }

    fn holds(&self, resolved: &Path) -> bool {
        let key = denial_key(resolved);
        below(&key, &denial_key(&self.root))
            .is_some_and(|relative| !relative.split('/').any(sensitive_name))
            && !self.denied.iter().any(|root| within(&key, root))
    }

    /// Lets the open report a missing file, but only where its absence reveals nothing private.
    fn lacks(&self, requested: &Path) -> bool {
        for ancestor in requested.ancestors().skip(1) {
            let resolved = match ancestor.canonicalize() {
                Ok(resolved) => resolved,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(_) => return false,
            };
            // `SECRET~1` would tell whether a long secret name exists.
            let short_name = requested.strip_prefix(ancestor).is_ok_and(|rest| {
                rest.components()
                    .any(|part| part.as_os_str().to_string_lossy().contains('~'))
            });
            return !short_name && (resolved == self.root || self.holds(&resolved));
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
    root.parent().is_some()
        && [root, spelled].iter().all(|path| {
            let key = denial_key(path);
            !homes
                .iter()
                .any(|(home, canonical)| within(home, &key) || within(canonical, &key))
                && private.iter().all(|root| {
                    !within(&key, root) || below(&key, root).is_some_and(in_provisioned_workspace)
                })
                && !is_private_folder(&key)
        })
}

fn in_provisioned_workspace(relative: &str) -> bool {
    relative
        .strip_prefix("provisioned-workspaces/")
        .is_some_and(|workspace| !workspace.is_empty())
}

fn is_private_folder(key: &str) -> bool {
    let names: Vec<_> = key.split('/').map(str::to_ascii_lowercase).collect();
    names.iter().enumerate().any(|(index, name)| {
        let holds_checkouts = |container: &str| {
            names.get(index + 1).is_some_and(|next| next == container)
                && names.get(index + 2).is_some_and(|next| !next.is_empty())
        };
        if is_domios_instance_dir(name) {
            return !holds_checkouts("provisioned-workspaces");
        }
        // Agents keep ordinary project checkouts under these two.
        if matches!(name.as_str(), ".claude" | ".codex") {
            return !holds_checkouts("worktrees");
        }
        // Looser than file names: a project called `token-service` is an ordinary folder.
        private_home(name)
            || matches!(
                name.as_str(),
                ".ssh" | ".aws" | ".azure" | ".gnupg" | ".kube" | ".docker"
            )
            || matches!(
                name.as_str(),
                "secret" | "credential" | "token" | "tokens" | "password"
            )
            || name
                .split(['.', '-', '_'])
                .any(|part| matches!(part, "secrets" | "credentials" | "passwords"))
    })
}

fn private_home(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".config"
            | ".gemini"
            | ".cursor"
            | ".copilot"
            | ".opencode"
            | ".qwen"
            | ".grok"
            | ".anthropic"
            | ".openai"
            | ".password-store"
            | ".vault"
            | ".oci"
            | ".gcloud"
            | "gcloud"
            | ".terraform.d"
            | ".mozilla"
            | ".thunderbird"
    )
}

/// Stricter than `secret_component`, for files nobody named; a chat reference still opens them.
fn sensitive_name(component: &str) -> bool {
    let name = component.to_ascii_lowercase();
    let mut parts = name.split('.');
    let stem = parts.next().unwrap_or_default();
    let extension = parts.next_back().unwrap_or_default();
    let auth_file = matches!(stem, "auth" | "oauth" | "oauth2" | "authentication")
        && matches!(
            extension,
            "json" | "yaml" | "yml" | "toml" | "ini" | "conf" | "cfg" | "txt" | "xml"
        );
    secret_component(&name)
        || private_home(&name)
        || auth_file
        || name.starts_with(".env")
        || name.ends_with(".env")
        || name.contains(".env.")
        || name.starts_with("ssh_host_")
        || name.ends_with("_key")
        || (name.starts_with('.') && name.ends_with("_history"))
        || [
            "secret",
            "passwd",
            "apikey",
            "api_key",
            "api-key",
            "private_key",
            "private-key",
            ".pem",
            ".key.",
            ".key~",
        ]
        .iter()
        .any(|marker| name.contains(marker))
        || matches!(
            extension,
            "ppk" | "asc" | "age" | "gpg" | "p8" | "p12" | "pfx" | "jks" | "keystore" | "kdbx"
        )
        || matches!(
            name.as_str(),
            ".gitconfig"
                | ".pgpass"
                | "pgpass.conf"
                | ".my.cnf"
                | ".mylogin.cnf"
                | "_netrc"
                | ".boto"
                | ".s3cfg"
                | "kubeconfig"
                | "hosts.yml"
        )
}
