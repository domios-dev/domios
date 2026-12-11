use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

const MAX_ENTRIES: usize = 20_000;
const MAX_LINKS: usize = 1024;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;

fn safe_path(name: &str) -> Result<PathBuf, String> {
    if name.contains('\\') || name.contains(':') || name.is_empty() {
        return Err("invalid archive path".into());
    }
    let path = Path::new(name);
    let mut result = PathBuf::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return Err("invalid archive path".into());
        };
        let name = part.to_str().ok_or("invalid archive path")?;
        let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
        if name.ends_with(' ')
            || name.ends_with('.')
            || matches!(
                stem.as_str(),
                "CON"
                    | "PRN"
                    | "AUX"
                    | "NUL"
                    | "CONIN$"
                    | "CONOUT$"
                    | "COM1"
                    | "COM2"
                    | "COM3"
                    | "COM4"
                    | "COM5"
                    | "COM6"
                    | "COM7"
                    | "COM8"
                    | "COM9"
                    | "COM¹"
                    | "COM²"
                    | "COM³"
                    | "LPT1"
                    | "LPT2"
                    | "LPT3"
                    | "LPT4"
                    | "LPT5"
                    | "LPT6"
                    | "LPT7"
                    | "LPT8"
                    | "LPT9"
                    | "LPT¹"
                    | "LPT²"
                    | "LPT³"
            )
        {
            return Err("invalid archive path".into());
        }
        result.push(part);
    }
    if result.as_os_str().is_empty() {
        return Err("invalid archive path".into());
    }
    Ok(result)
}

fn real_parents(root: &Path, relative: &Path) -> Result<(), String> {
    let mut current = root.to_path_buf();
    if let Some(parent) = relative.parent() {
        for component in parent.components() {
            current.push(component);
            let metadata =
                std::fs::symlink_metadata(&current).map_err(|error| error.to_string())?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err("archive link has a linked parent".into());
            }
        }
    }
    Ok(())
}

fn link_target(link: &Path, target: &str) -> Result<PathBuf, String> {
    if target.is_empty() || target.contains('\\') || target.contains(':') {
        return Err("invalid archive link".into());
    }
    let mut resolved = link.parent().unwrap_or_else(|| Path::new("")).to_path_buf();
    for component in Path::new(target).components() {
        match component {
            Component::Normal(part) => resolved.push(part),
            Component::CurDir => {}
            Component::ParentDir if resolved.pop() => {}
            _ => return Err("archive link escapes destination".into()),
        }
    }
    Ok(resolved)
}

pub fn extract_zip_file(
    archive_path: &Path,
    destination: &Path,
    cancelled: impl Fn() -> bool,
) -> Result<(), String> {
    let destination_metadata =
        std::fs::symlink_metadata(destination).map_err(|error| error.to_string())?;
    if !destination_metadata.is_dir() || destination_metadata.file_type().is_symlink() {
        return Err("archive destination must be a real directory".into());
    }
    if std::fs::read_dir(destination)
        .map_err(|error| error.to_string())?
        .next()
        .is_some()
    {
        return Err("archive destination must be empty".into());
    }
    let file = std::fs::File::open(archive_path).map_err(|error| error.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    if archive.len() > MAX_ENTRIES {
        return Err("archive has too many entries".into());
    }
    let mut names = HashSet::new();
    let mut links = Vec::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        if cancelled() {
            return Err("installation cancelled".into());
        }
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        let relative = safe_path(&entry.name().map_err(|error| error.to_string())?)?;
        let key = relative.to_string_lossy().to_ascii_lowercase();
        if !names.insert(key) {
            return Err("duplicate archive path".into());
        }
        total = total.checked_add(entry.size()).ok_or("archive too large")?;
        if entry.size() > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES {
            return Err("archive too large".into());
        }
        let target = destination.join(&relative);
        if entry.is_dir() {
            std::fs::create_dir_all(&target).map_err(|error| error.to_string())?;
        } else if entry.is_symlink() {
            if links.len() >= MAX_LINKS {
                return Err("archive has too many links".into());
            }
            let mut value = String::new();
            entry
                .take(4097)
                .read_to_string(&mut value)
                .map_err(|error| error.to_string())?;
            if value.len() > 4096 {
                return Err("invalid archive link".into());
            }
            let _ = link_target(&relative, &value)?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            links.push((relative, value));
        } else {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let mut output = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|error| error.to_string())?;
            let expected = entry.size();
            let copied = {
                let mut reader = Read::by_ref(&mut entry).take(expected + 1);
                let mut copied = 0u64;
                let mut buffer = [0u8; 65536];
                loop {
                    if cancelled() {
                        return Err("installation cancelled".into());
                    }
                    let count = reader
                        .read(&mut buffer)
                        .map_err(|error| error.to_string())?;
                    if count == 0 {
                        break;
                    }
                    output
                        .write_all(&buffer[..count])
                        .map_err(|error| error.to_string())?;
                    copied += count as u64;
                }
                copied
            };
            if copied != expected {
                return Err("archive entry length mismatch".into());
            }
            output.flush().map_err(|error| error.to_string())?;
            #[cfg(unix)]
            if let Some(mode) = entry.unix_mode() {
                use std::os::unix::fs::PermissionsExt;
                output
                    .set_permissions(std::fs::Permissions::from_mode(mode & 0o777))
                    .map_err(|error| error.to_string())?;
            }
        }
    }
    let canonical_root = destination
        .canonicalize()
        .map_err(|error| error.to_string())?;
    while !links.is_empty() {
        let mut pending = Vec::new();
        #[cfg(unix)]
        let mut created = 0;
        #[cfg(not(unix))]
        let created = 0;
        for (path, target) in links {
            if cancelled() {
                return Err("installation cancelled".into());
            }
            real_parents(destination, &path)?;
            let _ = link_target(&path, &target)?;
            let resolved_target = destination
                .join(path.parent().unwrap_or_else(|| Path::new("")))
                .join(&target);
            let resolved = match resolved_target.canonicalize() {
                Ok(resolved) => resolved,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    pending.push((path, target));
                    continue;
                }
                Err(error) => return Err(error.to_string()),
            };
            if !resolved.starts_with(&canonical_root) {
                return Err("archive link escapes destination".into());
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&target, destination.join(&path))
                    .map_err(|error| error.to_string())?;
                created += 1;
            }
            #[cfg(not(unix))]
            {
                let _ = target;
                return Err("archive links are not supported on this platform".into());
            }
        }
        if created == 0 {
            return Err("archive link target is missing or cyclic".into());
        }
        links = pending;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
