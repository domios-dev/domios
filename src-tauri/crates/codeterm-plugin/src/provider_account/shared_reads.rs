use codeterm_util::fs_links::{file_identity, FileIdentity};
#[cfg(windows)]
use std::path::Prefix;
use std::{
    collections::{HashSet, VecDeque},
    ffi::OsString,
    fs::File,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use serde::Serialize;

use super::storage::{SharedStoragePath, StoragePathKind};

#[derive(Debug, Clone, Serialize)]
pub enum SharedReadGrant {
    Directory { path: PathBuf },
    File { path: PathBuf },
    VersionedSqlite { directory: PathBuf, stem: String },
}

impl SharedReadGrant {
    pub fn from_layout(layout: &SharedStoragePath, base: &Path) -> Result<Self, String> {
        if !base.is_absolute()
            || layout.path.is_empty()
            || layout.path.starts_with(['/', '\\'])
            || layout
                .path
                .split(['/', '\\'])
                .any(|part| matches!(part, "." | "..") || part.contains([':', '\0']))
        {
            return Err("shared storage path must remain inside its declared root".into());
        }
        let path = layout
            .path
            .split(['/', '\\'])
            .fold(base.to_owned(), |root, part| root.join(part));
        let grant = match layout.kind {
            StoragePathKind::Directory => Self::Directory { path },
            StoragePathKind::File => Self::File { path },
            StoragePathKind::VersionedSqlite => Self::VersionedSqlite {
                directory: path
                    .parent()
                    .ok_or("shared SQLite directory is required")?
                    .into(),
                stem: path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or("shared SQLite stem is required")?
                    .into(),
            },
        };
        grant.validate()?;
        Ok(grant)
    }

    pub(super) fn validate(&self) -> Result<(), String> {
        let path = match self {
            Self::Directory { path } | Self::File { path } => path,
            Self::VersionedSqlite { directory, stem } => {
                if stem.is_empty() || stem.contains(['/', '\\', ':', '\0', '*', '?']) {
                    return Err("invalid shared SQLite filename stem".into());
                }
                directory
            }
        };
        if !path.is_absolute() {
            return Err("shared storage authority requires an absolute path".into());
        }
        Ok(())
    }

    pub fn pin(self, exclusions: &[PathBuf]) -> Result<PinnedSharedReadGrant, String> {
        self.pin_with_identities(exclusions, &[])
    }

    pub(super) fn pin_with_identities(
        self,
        exclusions: &[PathBuf],
        retained: &[FileIdentity],
    ) -> Result<PinnedSharedReadGrant, String> {
        self.validate()?;
        let resolved = codeterm_util::project_roots::canonical_target(self.root())
            .ok_or("Shared storage target cannot be resolved")?;
        let held = if matches!(self, Self::File { .. }) && resolved.is_file() {
            Some(Arc::new(
                File::open(&resolved).map_err(|error| error.to_string())?,
            ))
        } else {
            None
        };
        let identity = held
            .as_ref()
            .map(|file| codeterm_util::fs_links::identity(file))
            .transpose()
            .map_err(|error| error.to_string())?;
        let pinned = PinnedSharedReadGrant {
            grant: self,
            resolved,
            identity,
            _held: held,
        };
        let mut canonical_exclusions = Vec::with_capacity(exclusions.len());
        for exclusion in exclusions {
            let exclusion = codeterm_util::project_roots::canonical_target(exclusion)
                .ok_or("Isolated storage target cannot be resolved")?;
            if path_starts_with(&pinned.resolved, &exclusion)
                || pinned.allows_resolved(&exclusion)
                || (matches!(pinned.grant, Self::Directory { .. })
                    && path_starts_with(&exclusion, &pinned.resolved))
            {
                return Err("Shared history overlaps isolated account storage".into());
            }
            canonical_exclusions.push(exclusion);
        }
        let mut identities = exclusions
            .iter()
            .map(|path| file_identity(path))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        identities.extend_from_slice(retained);
        reject_isolated_aliases(&pinned, &canonical_exclusions, &identities)?;
        Ok(pinned)
    }

    fn root(&self) -> &Path {
        match self {
            Self::Directory { path } | Self::File { path } => path,
            Self::VersionedSqlite { directory, .. } => directory,
        }
    }
}

#[derive(Clone, Serialize)]
pub struct PinnedSharedReadGrant {
    grant: SharedReadGrant,
    resolved: PathBuf,
    identity: Option<FileIdentity>,
    #[serde(skip)]
    _held: Option<Arc<File>>,
}

impl PinnedSharedReadGrant {
    pub fn resolved(&self) -> &Path {
        &self.resolved
    }

    pub(super) fn directory_target(&self) -> Option<&Path> {
        matches!(self.grant, SharedReadGrant::Directory { .. }).then_some(self.resolved.as_path())
    }

    pub(super) fn allows(&self, target: &Path) -> bool {
        codeterm_util::project_roots::canonical_target(self.grant.root()).as_deref()
            == Some(self.resolved.as_path())
            && self.identity.is_none_or(|expected| {
                file_identity(self.grant.root()).ok().flatten() == Some(expected)
            })
            && self.allows_resolved(target)
    }

    pub(super) fn covers_path(&self, path: &Path, target: &Path) -> bool {
        path.starts_with(self.grant.root()) || target.starts_with(&self.resolved)
    }

    fn allows_resolved(&self, target: &Path) -> bool {
        match &self.grant {
            SharedReadGrant::Directory { .. } => target.starts_with(&self.resolved),
            SharedReadGrant::File { .. } => {
                target == self.resolved
                    || self.identity.is_some_and(|expected| {
                        file_identity(target).ok().flatten() == Some(expected)
                    })
            }
            SharedReadGrant::VersionedSqlite { stem, .. } => {
                target == self.resolved
                    || (target.parent() == Some(self.resolved.as_path())
                        && target
                            .file_name()
                            .and_then(|name| name.to_str())
                            .is_some_and(|name| versioned_sqlite_name(stem, name)))
            }
        }
    }
}

fn versioned_sqlite_name(stem: &str, name: &str) -> bool {
    let name = name
        .strip_suffix("-wal")
        .or_else(|| name.strip_suffix("-shm"))
        .unwrap_or(name);
    name.strip_prefix(stem)
        .and_then(|name| name.strip_suffix(".sqlite"))
        .is_some_and(|version| {
            !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit())
        })
}

fn is_link(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_type().is_symlink()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn path_starts_with(path: &Path, base: &Path) -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    {
        let mut path_components = path.components();
        for base_component in base.components() {
            let Some(path_component) = path_components.next() else {
                return false;
            };
            let left = path_component.as_os_str();
            let right = base_component.as_os_str();
            let equal = match (left.to_str(), right.to_str()) {
                (Some(left), Some(right)) => left.to_lowercase() == right.to_lowercase(),
                _ => left == right,
            };
            if !equal {
                return false;
            }
        }
        true
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        path.starts_with(base)
    }
}

fn overlaps_exclusions(target: &Path, exclusions: &[PathBuf], reject_ancestors: bool) -> bool {
    exclusions.iter().any(|excluded| {
        path_starts_with(target, excluded)
            || (reject_ancestors && path_starts_with(excluded, target))
    })
}

fn entry_vanished(path: &Path) -> bool {
    matches!(
        std::fs::symlink_metadata(path),
        Err(error) if error.kind() == ErrorKind::NotFound
    )
}

enum LinkComponent {
    #[cfg(windows)]
    DiskRoot(char),
    #[cfg(not(windows))]
    Root,
    Parent,
    Normal(OsString),
}

enum DanglingTarget {
    Vanished,
    Missing(PathBuf),
    Live(PathBuf),
}

fn parse_link_components(target: &Path) -> Result<(bool, Vec<LinkComponent>), String> {
    let mut components = target.components();
    let mut parsed = Vec::new();
    #[cfg(windows)]
    let is_absolute = if target.is_absolute() {
        let Some(Component::Prefix(prefix)) = components.next() else {
            return Err("Shared history target cannot be resolved".into());
        };
        let drive = match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) if drive.is_ascii_alphabetic() => {
                drive as char
            }
            _ => return Err("Shared history target cannot be resolved".into()),
        };
        if !matches!(components.next(), Some(Component::RootDir)) {
            return Err("Shared history target cannot be resolved".into());
        }
        parsed.push(LinkComponent::DiskRoot(drive));
        true
    } else {
        if target.has_root() {
            return Err("Shared history target cannot be resolved".into());
        }
        false
    };
    #[cfg(not(windows))]
    let is_absolute = if target.is_absolute() {
        if !matches!(components.next(), Some(Component::RootDir)) {
            return Err("Shared history target cannot be resolved".into());
        }
        parsed.push(LinkComponent::Root);
        true
    } else {
        false
    };
    for component in components {
        match component {
            Component::CurDir => {}
            Component::ParentDir => parsed.push(LinkComponent::Parent),
            Component::Normal(part) => parsed.push(LinkComponent::Normal(part.to_os_string())),
            Component::Prefix(_) | Component::RootDir => {
                return Err("Shared history target cannot be resolved".into());
            }
        }
    }
    Ok((is_absolute, parsed))
}

fn resolve_dangling_link(link_path: &Path) -> Result<DanglingTarget, String> {
    let raw_target = match std::fs::read_link(link_path) {
        Ok(target) => target,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(DanglingTarget::Vanished),
        Err(_) => return Err("Shared history target cannot be resolved".into()),
    };
    let (is_absolute, components) = parse_link_components(&raw_target)?;
    let mut current = if is_absolute {
        PathBuf::new()
    } else {
        let parent = link_path
            .parent()
            .ok_or("Shared history target cannot be resolved")?;
        std::fs::canonicalize(parent).map_err(|_| "Shared history target cannot be resolved")?
    };
    let mut has_canonical_base = !is_absolute;
    let mut entered_missing = false;
    let mut hops = 0usize;
    let mut steps = 0usize;
    let mut pending = VecDeque::from(components);
    while let Some(component) = pending.pop_front() {
        steps += 1;
        if steps > 256 {
            return Err("Shared history target cannot be resolved".into());
        }
        match component {
            #[cfg(windows)]
            LinkComponent::DiskRoot(drive) => {
                if entered_missing || has_canonical_base {
                    return Err("Shared history target cannot be resolved".into());
                }
                current = std::fs::canonicalize(format!("{drive}:\\"))
                    .map_err(|_| "Shared history target cannot be resolved")?;
                has_canonical_base = true;
            }
            #[cfg(not(windows))]
            LinkComponent::Root => {
                if entered_missing || has_canonical_base {
                    return Err("Shared history target cannot be resolved".into());
                }
                current = std::fs::canonicalize("/")
                    .map_err(|_| "Shared history target cannot be resolved")?;
                has_canonical_base = true;
            }
            LinkComponent::Parent => {
                if entered_missing || !has_canonical_base || !current.pop() {
                    return Err("Shared history target cannot be resolved".into());
                }
            }
            LinkComponent::Normal(part) => {
                if !has_canonical_base {
                    return Err("Shared history target cannot be resolved".into());
                }
                if entered_missing {
                    current.push(part);
                    continue;
                }
                let next = current.join(&part);
                match std::fs::symlink_metadata(&next) {
                    Err(error) if error.kind() == ErrorKind::NotFound => {
                        entered_missing = true;
                        current = next;
                    }
                    Err(error) => return Err(error.to_string()),
                    Ok(metadata) if is_link(&metadata) => {
                        hops += 1;
                        if hops > 32 {
                            return Err("Shared history target cannot be resolved".into());
                        }
                        let nested = std::fs::read_link(&next)
                            .map_err(|_| "Shared history target cannot be resolved")?;
                        let (nested_abs, nested_components) = parse_link_components(&nested)?;
                        if nested_abs {
                            current = PathBuf::new();
                            has_canonical_base = false;
                        }
                        for nested_component in nested_components.into_iter().rev() {
                            pending.push_front(nested_component);
                        }
                    }
                    Ok(_) => {
                        current = std::fs::canonicalize(&next)
                            .map_err(|_| "Shared history target cannot be resolved")?;
                    }
                }
            }
        }
    }
    if !has_canonical_base {
        return Err("Shared history target cannot be resolved".into());
    }
    if entered_missing {
        Ok(DanglingTarget::Missing(current))
    } else {
        Ok(DanglingTarget::Live(current))
    }
}

fn reject_isolated_aliases(
    grant: &PinnedSharedReadGrant,
    exclusions: &[PathBuf],
    identities: &[FileIdentity],
) -> Result<(), String> {
    let mut paths = vec![(grant.resolved.clone(), true)];
    let mut visited = HashSet::new();
    let mut count = 0;
    while let Some((path, is_root)) = paths.pop() {
        count += 1;
        if count > 65_536 {
            return Err("Shared history inspection exceeds its entry bound".into());
        }
        let reject_ancestors =
            !is_root || !matches!(grant.grant, SharedReadGrant::VersionedSqlite { .. });
        let lmeta = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        let target = match std::fs::canonicalize(&path) {
            Ok(target) => target,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if is_root {
                    return Err("Shared history target cannot be resolved".into());
                }
                if !is_link(&lmeta) {
                    if entry_vanished(&path) {
                        continue;
                    }
                    return Err("Shared history target cannot be resolved".into());
                }
                match resolve_dangling_link(&path)? {
                    DanglingTarget::Vanished => continue,
                    DanglingTarget::Missing(missing) => {
                        if overlaps_exclusions(&missing, exclusions, true) {
                            return Err("Shared history overlaps isolated account storage".into());
                        }
                        continue;
                    }
                    DanglingTarget::Live(live) => live,
                }
            }
            Err(error) => return Err(error.to_string()),
        };
        if overlaps_exclusions(&target, exclusions, reject_ancestors) {
            return Err("Shared history overlaps isolated account storage".into());
        }
        if !visited.insert(target.clone()) {
            continue;
        }
        let metadata = match std::fs::metadata(&target) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if !is_root && entry_vanished(&path) {
                    continue;
                }
                return Err("Shared history target cannot be resolved".into());
            }
            Err(error) => return Err(error.to_string()),
        };
        if metadata.is_dir() {
            let entries = match std::fs::read_dir(&target) {
                Ok(entries) => entries,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    if !is_root && entry_vanished(&path) {
                        continue;
                    }
                    return Err("Shared history target cannot be resolved".into());
                }
                Err(error) => return Err(error.to_string()),
            };
            for entry in entries {
                let entry_path = match entry {
                    Ok(entry) => entry.path(),
                    Err(error) if error.kind() == ErrorKind::NotFound => continue,
                    Err(error) => return Err(error.to_string()),
                };
                if let SharedReadGrant::VersionedSqlite { stem, .. } = &grant.grant {
                    if !entry_path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| versioned_sqlite_name(stem, name))
                    {
                        continue;
                    }
                }
                paths.push((entry_path, false));
            }
        } else if file_identity(&target)
            .map_err(|error| error.to_string())?
            .is_some_and(|identity| identities.contains(&identity))
        {
            return Err(
                "Shared history aliases an isolated credential or configuration file".into(),
            );
        }
    }
    Ok(())
}
