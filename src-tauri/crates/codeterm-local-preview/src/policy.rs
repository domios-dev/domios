use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::references::{is_shown_image, path_key};
use crate::html_preview::{
    checked_path, checked_root_path, is_text_media, passive_media_mime, resolve_local_path,
    resolve_local_root,
};

mod own_files;
use own_files::{is_grantable, owner_sensitive, private_places, OwnFolder};

pub struct PreviewPolicy {
    references: std::sync::Arc<HashSet<String>>,
    /// Items of a referenced `<ds-canvas src>` file count as referenced through that board.
    canvas_items: HashSet<String>,
    /// Pictures the host recorded from this machine's agents; only the owner's view reads them.
    owner_images: HashSet<String>,
    denied: Vec<String>,
    uploads: Vec<PathBuf>,
    upload_denied: Vec<String>,
    referenced_uploads: Vec<PathBuf>,
    referenced_upload_denied: Vec<String>,
    own_pad: Option<PathBuf>,
    exact_pad_read: Option<(PathBuf, PathBuf)>,
    agent_pads: Option<(PathBuf, PathBuf)>,
    pad_denied: Vec<String>,
    provisioned_homes: Vec<(String, String)>,
    provisioned_denied: Vec<String>,
    workspace: Option<PathBuf>,
    workspace_denied: Vec<String>,
    own_folders: Vec<OwnFolder>,
    own_files: bool,
    owner_read: bool,
    owner_denied: Vec<String>,
    unsettled: Option<String>,
}

pub struct PreviewRoots {
    pub configured: Vec<PathBuf>,
    pub private: Vec<PathBuf>,
    pub uploads: Vec<PathBuf>,
    pub own_pad: Option<PathBuf>,
    pub agent_pads: Option<PathBuf>,
    /// The tab's working directory; it may sit under a private root, such as a provisioned workspace.
    pub workspace: Option<PathBuf>,
    pub ssh: Option<PathBuf>,
}

impl PreviewPolicy {
    pub fn for_context(references: HashSet<String>, roots: PreviewRoots) -> Result<Self, String> {
        let mut private = roots.private;
        private.extend(roots.agent_pads.iter().cloned());
        let mut denied = roots.configured.clone();
        denied.extend(private.iter().cloned());
        denied.extend(roots.ssh.clone());
        let mut evidence_denied = roots.configured.clone();
        evidence_denied.extend(roots.ssh.clone());
        let mut policy = Self::new(references, &denied)?;
        for uploads in roots.uploads {
            policy = policy.with_uploads(&uploads, &roots.configured)?;
        }
        if let Some(root) = &roots.agent_pads {
            let root = known_root(root)?;
            if let Ok(canonical) = resolve_local_root(&root) {
                policy.agent_pads = Some((root, canonical));
            }
        }
        policy.provisioned_homes = provisioned_homes(&private, roots.ssh.as_deref());
        policy.owner_denied = private_places(&policy.provisioned_homes);
        policy.provisioned_denied = Self::new(HashSet::new(), &evidence_denied)?.denied;
        if let Some(pad) = roots.own_pad {
            policy = policy.with_own_pad(&pad, &evidence_denied)?;
        } else if policy.agent_pads.is_some() {
            policy.pad_denied = policy.provisioned_denied.clone();
        }
        if let Some(workspace) = roots.workspace {
            let mut workspace_denied = evidence_denied;
            workspace_denied.extend(roots.agent_pads);
            policy = policy.with_workspace(&workspace, &private, &workspace_denied)?;
        }
        Ok(policy)
    }

    pub fn new(references: HashSet<String>, denied: &[PathBuf]) -> Result<Self, String> {
        let mut roots = Vec::new();
        for path in denied {
            let validated = known_root(path)?;
            roots.push(denial_key(&validated));
            if let Ok(canonical) = resolve_local_root(&validated) {
                roots.push(denial_key(&canonical));
            }
        }
        Ok(Self {
            references: references.into(),
            canvas_items: HashSet::new(),
            owner_images: HashSet::new(),
            denied: roots,
            uploads: Vec::new(),
            upload_denied: Vec::new(),
            referenced_uploads: Vec::new(),
            referenced_upload_denied: Vec::new(),
            own_pad: None,
            exact_pad_read: None,
            agent_pads: None,
            pad_denied: Vec::new(),
            provisioned_homes: Vec::new(),
            provisioned_denied: Vec::new(),
            workspace: None,
            workspace_denied: Vec::new(),
            own_folders: Vec::new(),
            own_files: false,
            owner_read: false,
            owner_denied: Vec::new(),
            unsettled: None,
        })
    }

    /// Admits reads of the tab's own pad and workspace files without a chat reference.
    /// Private roots, secret names and link escapes stay refused, and writes still need a reference.
    pub fn with_own_files(mut self) -> Self {
        self.own_files = true;
        self
    }

    pub fn with_owner_files(mut self) -> Self {
        self.owner_read = true;
        self.own_files = true;
        self
    }

    fn authorize_owner(&self, requested: &Path, canonical: Option<&Path>) -> Result<(), String> {
        if self.exact_pad_read.is_none()
            && self
                .own_folders
                .iter()
                .any(|folder| folder.admits_owner(requested, canonical))
        {
            return Ok(());
        }
        if let Some((_, pads)) = &self.agent_pads {
            let ordinary = std::iter::once(requested).chain(canonical).all(|path| {
                below(&denial_key(path), &denial_key(pads))
                    .is_some_and(|relative| !owner_sensitive(relative))
            });
            if ordinary && self.inside(pads, &self.pad_denied, requested, canonical) {
                return Ok(());
            }
        }
        for path in std::iter::once(requested).chain(canonical) {
            let key = denial_key(path);
            if owner_sensitive(&key)
                || self
                    .denied
                    .iter()
                    .chain(&self.owner_denied)
                    .any(|root| within(&key, root))
            {
                return Err("Preview path is private".into());
            }
        }
        Ok(())
    }

    /// Adds the host-recorded pictures. They count only together with `with_own_files`, only for
    /// picture formats, and never for writes.
    pub fn with_owner_images(mut self, images: HashSet<String>) -> Self {
        self.owner_images = images;
        self
    }

    /// Reports `reason` instead of "not referenced" while the reference inventory is incomplete.
    pub fn with_unsettled_inventory(mut self, reason: Option<String>) -> Self {
        self.unsettled = reason;
        self
    }

    /// Whether every path is admitted by `with_own_files` alone.
    pub fn owns_all(&self, paths: &[String]) -> bool {
        paths
            .iter()
            .all(|raw| checked_path(raw).is_ok_and(|path| self.owns(&path, None)))
    }

    fn owns(&self, requested: &Path, canonical: Option<&Path>) -> bool {
        self.own_files
            && self.exact_pad_read.is_none()
            && self
                .own_folders
                .iter()
                .any(|folder| folder.admits(requested, canonical))
    }

    /// Where to open `raw`: an own file reached through a link above its folder is opened under the
    /// resolved folder, and every other path stays as requested.
    pub fn location(&self, raw: &str) -> String {
        let normalized = checked_path(raw).ok();
        if self.owner_read {
            if let Some(path) = &normalized {
                if self.authorize_owner(path, None).is_ok() {
                    if let Ok(resolved) = resolve_local_path(path) {
                        if self.authorize_owner(path, Some(&resolved)).is_ok() {
                            let text = resolved.to_string_lossy();
                            return text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned();
                        }
                    }
                }
            }
        }
        let located = normalized.as_ref().and_then(|path| {
            let owned = self.own_files && self.exact_pad_read.is_none();
            self.own_folders
                .iter()
                .filter(|folder| owned && folder.admits(path, None))
                .find_map(|folder| folder.locate(path))
        });
        located.or(normalized).map_or_else(
            || raw.to_owned(),
            |path| path.to_string_lossy().into_owned(),
        )
    }

    fn own_roots(&self) -> [(&Option<PathBuf>, &Vec<String>); 2] {
        [
            (&self.own_pad, &self.pad_denied),
            (&self.workspace, &self.workspace_denied),
        ]
    }

    pub fn with_reference_inventory(mut self, references: std::sync::Arc<HashSet<String>>) -> Self {
        self.references = references;
        self
    }

    pub fn with_exact_pad_read(mut self, pad: PathBuf, file: PathBuf) -> Self {
        self.exact_pad_read = Some((pad, file));
        self
    }

    pub fn allows_pad_file(&self, pad: &Path, requested: &Path, resolved: &Path) -> bool {
        self.inside(pad, &self.pad_denied, requested, Some(resolved))
            && !self
                .pad_denied
                .iter()
                .any(|root| within(&denial_key(requested), root))
    }

    /// Admits the item paths of a canvas file this policy already authorized; every other rule,
    /// such as private roots and secret names, still applies to them.
    pub fn with_canvas_items(mut self, items: impl IntoIterator<Item = String>) -> Self {
        self.canvas_items.extend(
            items
                .into_iter()
                .filter_map(|item| checked_path(&item).ok())
                .map(|path| path_key(&path)),
        );
        self
    }

    fn referenced(&self, requested: &Path) -> bool {
        self.named(requested)
            || (self.own_files
                && is_shown_image(requested)
                && self.owner_images.contains(&path_key(requested)))
    }

    /// Named by the chat itself, so every viewer of the tab may read it.
    fn named(&self, requested: &Path) -> bool {
        let key = path_key(requested);
        self.references.contains(&key) || self.canvas_items.contains(&key)
    }

    /// Owner write-back: a readable file outside the upload and attachment buckets, which hold
    /// pasted files and mesh-delivered copies rather than files the owner works on.
    pub fn authorize_write(
        &self,
        requested: &Path,
        canonical: Option<&Path>,
    ) -> Result<(), String> {
        if self.exact_pad_read.is_some() {
            return Err("Preview path is not writable".into());
        }
        self.authorize_referenced(requested, canonical)?;
        if self.referenced(requested) && !self.named(requested) {
            return Err("Preview path is not writable".into());
        }
        let buckets = self.uploads.iter().chain(&self.referenced_uploads);
        let resolved = canonical
            .map(Path::to_path_buf)
            .or_else(|| resolve_local_path(&requested).ok());
        let inside = |path: &Path| buckets.clone().any(|root| path.starts_with(root));
        if std::iter::once(requested)
            .chain(resolved.as_deref())
            .any(inside)
        {
            return Err("Preview path is not writable".into());
        }
        Ok(())
    }

    pub fn with_uploads(mut self, uploads: &Path, denied: &[PathBuf]) -> Result<Self, String> {
        self.upload_denied = Self::new(HashSet::new(), denied)?.denied;
        if let Ok(root) = resolve_local_root(uploads) {
            self.uploads.push(root);
        }
        Ok(self)
    }

    /// Allow referenced files directly inside a trusted evidence directory while keeping other
    /// paths under denied roots private.
    pub fn with_referenced_uploads(
        mut self,
        uploads: &Path,
        denied: &[PathBuf],
    ) -> Result<Self, String> {
        self.referenced_upload_denied = Self::new(HashSet::new(), denied)?.denied;
        if let Ok(root) = resolve_local_root(uploads) {
            self.referenced_uploads.push(root);
        }
        Ok(self)
    }

    pub fn with_own_pad(mut self, root: &Path, denied: &[PathBuf]) -> Result<Self, String> {
        let canonical = resolve_local_root(root).map_err(|_| "Unable to resolve preview pad")?;
        self.pad_denied = Self::new(HashSet::new(), denied)?.denied;
        let spelled = self
            .agent_pads
            .as_ref()
            .zip(canonical.file_name())
            .map(|((pads, _), name)| pads.join(name));
        let spellings: Vec<_> = std::iter::once(root).chain(spelled.as_deref()).collect();
        self.own_folders.push(OwnFolder::new(
            canonical.clone(),
            &spellings,
            self.pad_denied.clone(),
        ));
        self.own_pad = Some(canonical);
        Ok(self)
    }

    /// Admit referenced files under the tab's workspace even when it lives under a private root.
    /// A workspace that contains a private root gets no grant, and private roots that are not its
    /// ancestors stay refused inside it.
    pub fn with_workspace(
        mut self,
        root: &Path,
        private: &[PathBuf],
        denied: &[PathBuf],
    ) -> Result<Self, String> {
        let Ok(canonical) = resolve_local_root(root) else {
            return Ok(self);
        };
        let key = denial_key(&canonical);
        let private = Self::new(HashSet::new(), private)?.denied;
        if private.iter().any(|root| within(root, &key)) {
            return Ok(self);
        }
        let grantable = is_grantable(&canonical, root, &private, &self.provisioned_homes);
        let mut workspace_denied = Self::new(HashSet::new(), denied)?.denied;
        workspace_denied.extend(private.into_iter().filter(|root| !within(&key, root)));
        if grantable {
            let mut own_denied = workspace_denied.clone();
            own_denied.extend(
                private_places(&self.provisioned_homes)
                    .into_iter()
                    .filter(|place| !within(&key, place)),
            );
            self.own_folders
                .push(OwnFolder::new(canonical.clone(), &[root], own_denied));
        }
        self.workspace = Some(canonical);
        self.workspace_denied = workspace_denied;
        Ok(self)
    }

    fn inside(
        &self,
        root: &Path,
        denied: &[String],
        requested: &Path,
        canonical: Option<&Path>,
    ) -> bool {
        let resolved = canonical
            .map(Path::to_path_buf)
            .or_else(|| resolve_local_path(&requested).ok());
        resolved.as_deref().is_some_and(|path| {
            let Ok(relative) = path.strip_prefix(root) else {
                return false;
            };
            !relative.as_os_str().is_empty()
                && !relative
                    .components()
                    .any(|part| secret_component(&part.as_os_str().to_string_lossy()))
                && !denied
                    .iter()
                    .any(|denied| within(&denial_key(path), denied))
        })
    }

    fn allows_cross_tab_pad(&self, requested: &Path, canonical: Option<&Path>) -> bool {
        let Some((root, canonical_root)) = &self.agent_pads else {
            return false;
        };
        let requested_key = denial_key(requested);
        if !self.referenced(requested)
            || !within(&requested_key, &denial_key(root))
            || self
                .pad_denied
                .iter()
                .any(|root| within(&requested_key, root))
        {
            return false;
        }
        let resolved = canonical
            .map(Path::to_path_buf)
            .or_else(|| resolve_local_path(&requested).ok());
        resolved.as_deref().is_some_and(|path| {
            path.parent() != Some(canonical_root)
                && self.inside(canonical_root, &self.pad_denied, requested, Some(path))
        })
    }

    fn allows_provisioned_workspace_media(
        &self,
        requested: &Path,
        canonical: Option<&Path>,
        accept: impl Fn(&Path) -> bool,
    ) -> bool {
        if self.exact_pad_read.is_some() || !self.referenced(requested) || !accept(requested) {
            return false;
        }
        let requested_key = denial_key(requested);
        if self
            .provisioned_denied
            .iter()
            .any(|root| within(&requested_key, root))
        {
            return false;
        }
        let resolved = canonical
            .map(Path::to_path_buf)
            .or_else(|| resolve_local_path(&requested).ok());
        let Some(resolved) = resolved.as_deref() else {
            return false;
        };
        if !accept(resolved) {
            return false;
        }
        let resolved_key = denial_key(resolved);
        if self
            .provisioned_denied
            .iter()
            .any(|root| within(&resolved_key, root))
        {
            return false;
        }
        self.provisioned_homes.iter().any(|(home, canonical_home)| {
            let requested_workspace = provisioned_workspace_id(&requested_key, home)
                .or_else(|| provisioned_workspace_id(&requested_key, canonical_home));
            let resolved_workspace = provisioned_workspace_id(&resolved_key, canonical_home);
            requested_workspace.is_some() && requested_workspace == resolved_workspace
        })
    }

    pub(crate) fn authorize_image(
        &self,
        requested: &Path,
        canonical: Option<&Path>,
    ) -> Result<(), String> {
        if self.owner_read || self.exact_pad_read.is_some() {
            return self.authorize(requested, canonical);
        }
        if is_shown_image(requested) && self.allows_cross_tab_pad(requested, canonical) {
            return Ok(());
        }
        if self.allows_provisioned_workspace_media(requested, canonical, is_passive_image) {
            return Ok(());
        }
        self.authorize(requested, canonical)
    }

    pub fn authorize_passive_media(
        &self,
        requested: &Path,
        canonical: Option<&Path>,
    ) -> Result<(), String> {
        if passive_media_mime(requested).is_none()
            || canonical.is_some_and(|path| passive_media_mime(path).is_none())
        {
            return Err("Unsupported passive media file extension".into());
        }
        if self.owner_read {
            return self.authorize(requested, canonical);
        }
        if self.exact_pad_read.is_none()
            && (self.allows_cross_tab_pad(requested, canonical)
                || self.allows_provisioned_workspace_media(requested, canonical, |path| {
                    passive_media_mime(path).is_some()
                }))
        {
            return Ok(());
        }
        self.authorize(requested, canonical)
    }

    pub fn authorize(&self, requested: &Path, canonical: Option<&Path>) -> Result<(), String> {
        if self.owner_read {
            return self.authorize_owner(requested, canonical);
        }
        if self.owns(requested, canonical) {
            return Ok(());
        }
        self.authorize_referenced(requested, canonical)
    }

    /// A document shows text, so text inside a picture or model format needs the chat to name it.
    /// `named` is the path as the request spelled it.
    pub fn authorize_document(
        &self,
        named: &str,
        requested: &Path,
        canonical: Option<&Path>,
    ) -> Result<(), String> {
        if !self.owner_read && (is_text_media(requested) || canonical.is_some_and(is_text_media)) {
            self.authorize_referenced(&checked_path(named)?, None)?;
        }
        self.authorize(requested, canonical)
    }

    /// Authorizes only what the chat references (or uploads), ignoring `with_own_files`.
    pub fn authorize_referenced(
        &self,
        requested: &Path,
        canonical: Option<&Path>,
    ) -> Result<(), String> {
        if let Some((pad, file)) = &self.exact_pad_read {
            let resolved = canonical
                .map(Path::to_path_buf)
                .or_else(|| resolve_local_path(&requested).ok());
            return if path_key(requested) == path_key(file)
                && resolved.as_ref() == Some(file)
                && self.allows_pad_file(pad, requested, file)
            {
                Ok(())
            } else {
                Err("Preview path is private".into())
            };
        }
        if self.referenced(requested) {
            for (root, denied) in self.own_roots() {
                if root
                    .as_deref()
                    .is_some_and(|root| self.inside(root, denied, requested, canonical))
                {
                    return Ok(());
                }
            }
        }
        if self.referenced(requested) {
            for uploads in &self.referenced_uploads {
                let direct_child = requested
                    .parent()
                    .and_then(|parent| resolve_local_path(&parent).ok())
                    .as_ref()
                    == Some(uploads)
                    && canonical.is_none_or(|path| path.parent() == Some(uploads.as_path()));
                let denied = self.referenced_upload_denied.iter().any(|root| {
                    std::iter::once(requested)
                        .chain(canonical)
                        .any(|path| within(&denial_key(path), root))
                });
                let secret = std::iter::once(requested)
                    .chain(canonical)
                    .any(|path| path_key(path).split('/').any(secret_component));
                if direct_child && !denied && !secret {
                    return Ok(());
                }
            }
        }
        // Uploads are user-provided artifacts; require a canonical direct child to exclude symlink escapes.
        for uploads in &self.uploads {
            if requested
                .parent()
                .and_then(|parent| resolve_local_path(&parent).ok())
                .as_ref()
                == Some(uploads)
                && canonical.is_none_or(|path| path.parent() == Some(uploads.as_path()))
                && !self.upload_denied.iter().any(|root| {
                    std::iter::once(requested)
                        .chain(canonical)
                        .any(|path| within(&denial_key(path), root))
                })
            {
                return Ok(());
            }
        }
        if !self.referenced(requested) {
            return Err(self
                .unsettled
                .clone()
                .unwrap_or_else(|| "Preview path is not referenced".into()));
        }
        for path in std::iter::once(requested).chain(canonical) {
            let key = denial_key(path);
            let denied_root = self.denied.iter().any(|root| within(&key, root));
            if denied_root || key.split('/').any(secret_component) {
                return Err("Preview path is private".into());
            }
        }
        Ok(())
    }
}

/// A root the host itself supplies; unlike a requested path it may be on the network, such as a
/// roaming home.
fn known_root(path: &Path) -> Result<PathBuf, String> {
    let text = path.to_string_lossy();
    let root = checked_root_path(&text).or_else(|error| {
        let network = cfg!(windows) && path.is_absolute() && text.starts_with(r"\\");
        let climbs = path
            .components()
            .any(|part| part == std::path::Component::ParentDir);
        if network && !climbs {
            Ok(path.to_path_buf())
        } else {
            Err(error)
        }
    })?;
    if root
        .components()
        .any(|part| part == std::path::Component::ParentDir)
    {
        resolve_local_root(&root)
            .map_err(|error| format!("Unable to resolve preview root: {error}"))
    } else {
        Ok(root)
    }
}

fn is_passive_image(path: &Path) -> bool {
    passive_media_mime(path).is_some_and(|mime| mime.starts_with("image/"))
}

fn is_domios_instance_dir(component: &str) -> bool {
    let name = component.to_ascii_lowercase();
    name.starts_with(".domios") || name.starts_with(".codeterm")
}

fn provisioned_homes(private: &[PathBuf], ssh: Option<&Path>) -> Vec<(String, String)> {
    let spellings =
        |path: &Path| std::iter::once(path.to_path_buf()).chain(resolve_local_root(path).ok());
    let mut candidates: Vec<PathBuf> = private
        .iter()
        .flat_map(|path| spellings(path))
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?;
            is_domios_instance_dir(name).then(|| path.parent().map(Path::to_path_buf))?
        })
        .collect();
    for path in ssh.into_iter().flat_map(spellings) {
        if let Some(parent) = {
            path.file_name()
                .and_then(|name| name.to_str())
                .filter(|name| name.eq_ignore_ascii_case(".ssh"))
                .and_then(|_| path.parent())
                .map(Path::to_path_buf)
        } {
            candidates.push(parent);
        }
    }
    if let Some(home) = dirs::home_dir() {
        candidates.push(home);
    }
    let mut homes = Vec::new();
    for candidate in candidates {
        let Ok(root) = known_root(&candidate) else {
            continue;
        };
        let Ok(canonical) = resolve_local_root(&root) else {
            continue;
        };
        let pair = (denial_key(&root), denial_key(&canonical));
        if !homes.contains(&pair) {
            homes.push(pair);
        }
    }
    homes
}

fn provisioned_workspace_id<'a>(key: &'a str, home: &str) -> Option<(&'a str, &'a str)> {
    let rest = if home.ends_with('/') {
        key.strip_prefix(home)?
    } else {
        key.strip_prefix(home)?.strip_prefix('/')?
    };
    let mut parts = rest.split('/');
    let instance = parts.next()?;
    let container = parts.next()?;
    let workspace = parts.next()?;
    if !is_domios_instance_dir(instance)
        || container != "provisioned-workspaces"
        || workspace.is_empty()
        || matches!(workspace, "." | "..")
        || secret_component(workspace)
    {
        return None;
    }
    let mut has_entry = false;
    for part in parts {
        if part.is_empty() || matches!(part, "." | "..") || secret_component(part) {
            return None;
        }
        has_entry = true;
    }
    has_entry.then_some((instance, workspace))
}

fn within(key: &str, root: &str) -> bool {
    key.trim_end_matches('/') == root.trim_end_matches('/') || below(key, root).is_some()
}

/// The part of `key` under `root`, which keeps its slash when it is a volume root.
fn below<'a>(key: &'a str, root: &str) -> Option<&'a str> {
    key.strip_prefix(root.strip_suffix('/').unwrap_or(root))?
        .strip_prefix('/')
        .filter(|relative| !relative.is_empty())
}

fn denial_key(path: &Path) -> String {
    let key = path_key(path);
    if cfg!(windows) {
        key.to_ascii_lowercase()
    } else {
        key
    }
}

fn secret_component(component: &str) -> bool {
    let name = component.to_ascii_lowercase();
    // Tracked legacy directories stay private until the owner moves them.
    if is_domios_instance_dir(&name)
        || name == ".env"
        || name.starts_with(".env.")
        || matches!(
            name.as_str(),
            ".ssh"
                | ".aws"
                | ".azure"
                | ".gnupg"
                | ".kube"
                | ".docker"
                | ".codex"
                | ".claude"
                | ".netrc"
                | ".npmrc"
                | ".pypirc"
        )
        || name.contains("token")
        || name.contains("credential")
        || name.contains("password")
        || matches!(
            name.as_str(),
            "auth.json" | "oauth.json" | "authentication.json"
        )
        || name.starts_with("id_rsa")
        || name.starts_with("id_dsa")
        || name.starts_with("id_ecdsa")
        || name.starts_with("id_ed25519")
        || name.ends_with(".pem")
        || name.ends_with(".key")
    {
        return true;
    }
    name.split(['.', '-', '_']).any(|part| {
        matches!(
            part,
            "secret"
                | "secrets"
                | "credential"
                | "credentials"
                | "token"
                | "tokens"
                | "password"
                | "passwords"
        )
    })
}
