use std::io;
use std::path::{Component, Path, PathBuf};

use super::{checked_path, open_checked, PreviewSource};

pub fn resolve_local_path(path: &Path) -> io::Result<PathBuf> {
    let text = path.to_string_lossy();
    open_checked(Path::new(local_spelling(&text)?), 0, true).map(|source| source.path)
}

pub(super) fn follow_link(
    target: &Path,
    parent: &Path,
    remaining: &Path,
    depth: usize,
) -> io::Result<PreviewSource> {
    with_local_target(target, parent, remaining, |path| {
        open_checked(path, depth + 1, true)
    })
}

fn with_local_target<T>(
    target: &Path,
    parent: &Path,
    remaining: &Path,
    open: impl FnOnce(&Path) -> io::Result<T>,
) -> io::Result<T> {
    let text = target.to_string_lossy();
    let text = local_spelling(&text)?;
    let target = Path::new(text);
    let joined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        parent.join(target)
    };
    let mut resolved = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::ParentDir => {
                if !resolved.pop() {
                    return Err(io::ErrorKind::InvalidInput.into());
                }
            }
            Component::CurDir => {}
            _ => resolved.push(part.as_os_str()),
        }
    }
    resolved.push(remaining);
    let validated = checked_path(&resolved.to_string_lossy()).map_err(io::Error::other)?;
    open(&validated)
}

fn local_spelling(text: &str) -> io::Result<&str> {
    let text = if cfg!(windows) {
        match text.strip_prefix(r"\\?\") {
            Some(local)
                if local.as_bytes().get(0..3).is_some_and(|drive| {
                    drive[0].is_ascii_alphabetic()
                        && drive[1] == b':'
                        && matches!(drive[2], b'/' | b'\\')
                }) =>
            {
                local
            }
            Some(_) => {
                return Err(io::Error::other(
                    "Network and device link targets are forbidden",
                ))
            }
            None => text,
        }
    } else {
        text
    };
    if text.starts_with(['\\', '\0']) || text.starts_with("//") || text.starts_with("/\\") {
        return Err(io::Error::other(
            "Network and device link targets are forbidden",
        ));
    }
    Ok(text)
}

#[cfg(test)]
mod tests;
