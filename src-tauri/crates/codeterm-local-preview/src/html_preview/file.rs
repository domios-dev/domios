use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

mod local_links;
pub use local_links::{resolve_local_path, resolve_local_root};

pub fn checked_path(raw: &str) -> Result<PathBuf, String> {
    checked_spelling(raw, false)
}

pub(crate) fn checked_root_path(raw: &str) -> Result<PathBuf, String> {
    checked_spelling(raw, true)
}

fn checked_spelling(raw: &str, parent_components: bool) -> Result<PathBuf, String> {
    let normalized = local_path(raw.trim())?;
    let raw = normalized.as_str();
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err("Local preview path must be absolute".into());
    }
    // Windows reads any two leading separators, such as `/\`, as a network path.
    if raw.starts_with(['\\', '\0'])
        || raw.starts_with("//")
        || raw.starts_with("/\\")
        || raw.len() > 4096
        || (!cfg!(windows) && raw.contains('\\'))
    {
        return Err("Local preview path is not a local disk path".into());
    }
    for (index, part) in raw.split(['/', '\\']).enumerate() {
        if part.is_empty() {
            continue;
        }
        if parent_components && matches!(part, "." | "..") {
            continue;
        }
        let drive = index == 0
            && part.len() == 2
            && part.as_bytes()[0].is_ascii_alphabetic()
            && part.ends_with(':');
        let unix_drive_folder = !cfg!(windows)
            && index == 1
            && raw.starts_with('/')
            && part.len() == 2
            && part.as_bytes()[0].is_ascii_alphabetic()
            && part.ends_with(':');
        if part == "."
            || part == ".."
            || (!drive && !unix_drive_folder && part.contains(':'))
            || part.chars().any(|c| c.is_control())
            || part.ends_with([' ', '.'])
        {
            return Err("Local preview path contains a forbidden component".into());
        }
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        if matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
        ) || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(*prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1"
                        | "2"
                        | "3"
                        | "4"
                        | "5"
                        | "6"
                        | "7"
                        | "8"
                        | "9"
                        | "\u{00b9}"
                        | "\u{00b2}"
                        | "\u{00b3}"
                )
            })
        }) {
            return Err("Local preview device paths are forbidden".into());
        }
    }
    #[cfg(target_os = "macos")]
    for (alias, target) in [("/tmp", "/private/tmp"), ("/var", "/private/var")] {
        // macOS exposes these protected system directories through root-owned aliases.
        if let Ok(rest) = path.strip_prefix(alias) {
            return Ok(Path::new(target).join(rest));
        }
    }
    Ok(path.to_path_buf())
}

fn local_path(raw: &str) -> Result<String, String> {
    let file_uri = raw
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"));
    let raw = if file_uri {
        let rest = raw
            .get(7..)
            .filter(|_| raw[5..].starts_with("//"))
            .ok_or("Local preview path is not a local disk path")?;
        let slash = rest
            .find('/')
            .ok_or("Local preview path is not a local disk path")?;
        let host = &rest[..slash];
        if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
            return Err("Local preview path is not a local disk path".into());
        }
        &rest[slash..]
    } else {
        raw
    };
    let decoded = if file_uri {
        let mut bytes = Vec::with_capacity(raw.len());
        let mut input = raw.bytes();
        while let Some(byte) = input.next() {
            if byte == b'%' {
                let high = input.next().and_then(|byte| (byte as char).to_digit(16));
                let low = input.next().and_then(|byte| (byte as char).to_digit(16));
                let (Some(high), Some(low)) = (high, low) else {
                    return Err("Local preview path has invalid percent encoding".into());
                };
                bytes.push((high * 16 + low) as u8);
            } else {
                bytes.push(byte);
            }
        }
        String::from_utf8(bytes).map_err(|_| "Local preview path has invalid percent encoding")?
    } else {
        raw.to_owned()
    };
    let bytes = decoded.as_bytes();
    if cfg!(windows)
        && bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && matches!(bytes[3], b'/' | b'\\')
    {
        Ok(decoded[1..].to_owned())
    } else {
        Ok(decoded)
    }
}

/// An authorized file remembered by path and identity, so no handle outlives a read.
pub(crate) struct PinnedFile {
    requested: PathBuf,
    identity: (u64, u64),
}

impl PinnedFile {
    pub fn new(requested: PathBuf, source: &PreviewSource) -> std::io::Result<Self> {
        Ok(Self {
            requested,
            identity: identity(&source.file)?,
        })
    }

    pub fn open(&self) -> std::io::Result<PreviewSource> {
        let source = secure_open(&self.requested)?;
        let metadata = source.file.metadata()?;
        if !metadata.is_file()
            || multiple_links(&source.file, &metadata).map_err(std::io::Error::other)?
            || identity(&source.file)? != self.identity
        {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        Ok(source)
    }
}

pub(crate) struct PreviewSource {
    pub path: PathBuf,
    pub size: u64,
    pub(super) file: File,
    #[cfg(windows)]
    _parents: Vec<File>,
}

impl PreviewSource {
    pub fn open(
        raw: &str,
        guard: &impl Fn(&Path, Option<&Path>) -> Result<(), String>,
    ) -> Result<Self, String> {
        let path = checked_path(raw)?;
        guard(&path, None)?;
        let mut source =
            secure_open(&path).map_err(|e| format!("Unable to open preview file: {e}"))?;
        guard(&path, Some(&source.path))?;
        let metadata = source.file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() {
            return Err("Local preview source is not a file".into());
        }
        if multiple_links(&source.file, &metadata)? {
            return Err("Local preview source is not a regular single-link file".into());
        }
        source.size = metadata.len();
        Ok(source)
    }

    pub fn read(&mut self, limit: u64) -> Result<Vec<u8>, String> {
        if self.size > limit {
            return Err(format!("Local preview source exceeds {limit} bytes"));
        }
        let mut bytes = Vec::new();
        (&mut self.file)
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > limit
            || self.file.metadata().map_err(|e| e.to_string())?.len() > limit
        {
            return Err(format!("Local preview source exceeds {limit} bytes"));
        }
        Ok(bytes)
    }
}

pub(super) fn secure_open(path: &Path) -> std::io::Result<PreviewSource> {
    open_checked(path, 0, false)
}

#[cfg(unix)]
fn open_checked(path: &Path, depth: usize, links: bool) -> std::io::Result<PreviewSource> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    if depth >= 40 {
        return Err(std::io::Error::other("Too many local links"));
    }
    let path = if links {
        checked_root_path(&path.to_string_lossy())
    } else {
        checked_path(&path.to_string_lossy())
    }
    .map_err(std::io::Error::other)?;
    let path = path.as_path();
    let mut parent = File::open("/")?;
    let mut current = PathBuf::from("/");
    let parts: Vec<_> = path
        .components()
        .filter_map(|part| match part {
            Component::Normal(name) => Some(name),
            Component::ParentDir => Some(std::ffi::OsStr::new("..")),
            _ => None,
        })
        .collect();
    for (index, name) in parts.iter().enumerate() {
        let name = CString::new(name.as_bytes()).map_err(|_| std::io::ErrorKind::InvalidInput)?;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if index + 1 < parts.len() {
                libc::O_DIRECTORY
            } else {
                0
            };
        // Descriptor-relative traversal prevents ancestor replacement from redirecting a read.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            if links {
                let mut target = vec![0u8; 4097];
                let count = unsafe {
                    libc::readlinkat(
                        parent.as_raw_fd(),
                        name.as_ptr(),
                        target.as_mut_ptr().cast(),
                        target.len(),
                    )
                };
                if count > 0 && (count as usize) < target.len() {
                    use std::os::unix::ffi::OsStringExt;
                    target.truncate(count as usize);
                    let target = PathBuf::from(std::ffi::OsString::from_vec(target));
                    let remaining: PathBuf = parts[index + 1..].iter().collect();
                    return local_links::follow_link(&target, &current, &remaining, depth);
                }
            }
            return Err(error);
        }
        parent = unsafe { File::from_raw_fd(fd) };
        if parts[index] == std::ffi::OsStr::new("..") {
            current.pop();
        } else {
            current.push(parts[index]);
        }
    }
    Ok(PreviewSource {
        path: current,
        size: 0,
        file: parent,
    })
}

#[cfg(unix)]
fn identity(file: &File) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(unix)]
fn multiple_links(_: &File, metadata: &std::fs::Metadata) -> Result<bool, String> {
    use std::os::unix::fs::MetadataExt;
    Ok(metadata.nlink() != 1)
}

#[cfg(windows)]
fn open_checked(path: &Path, depth: usize, links: bool) -> std::io::Result<PreviewSource> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    if depth >= 40 {
        return Err(std::io::Error::other("Too many local links"));
    }
    let path = if links {
        checked_root_path(&path.to_string_lossy())
    } else {
        checked_path(&path.to_string_lossy())
    }
    .map_err(std::io::Error::other)?;
    let path = path.as_path();
    let mut in_cloud = false;
    let mut current = PathBuf::new();
    let mut parents = Vec::new();
    let parts: Vec<_> = path.components().collect();
    for (index, part) in parts.iter().enumerate() {
        current.push(part.as_os_str());
        if !matches!(part, Component::Normal(_) | Component::ParentDir) {
            continue;
        }
        // Retained handles deny deletion/rename of every ancestor while this file is read.
        let handle = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&current)?;
        in_cloud = handle.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
        if in_cloud && !is_cloud_tag(reparse_tag(&handle)?) {
            if links {
                let target = std::fs::read_link(&current)?;
                let remaining: PathBuf = parts[index + 1..].iter().collect();
                return local_links::follow_link(
                    &target,
                    current.parent().ok_or(std::io::ErrorKind::InvalidInput)?,
                    &remaining,
                    depth,
                );
            }
            return Err(std::io::Error::other("Reparse points are forbidden"));
        }
        parents.push(handle);
    }
    let mut file = parents.pop().ok_or(std::io::ErrorKind::InvalidInput)?;
    if in_cloud {
        // Only a normal open makes the sync client fetch the content of an online-only file.
        let content = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?;
        if identity(&content)? != identity(&file)? {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        parents.push(std::mem::replace(&mut file, content));
    }
    Ok(PreviewSource {
        path: opened_path(&file)?,
        size: 0,
        file,
        _parents: parents,
    })
}

/// OneDrive and other sync clients mark files with these tags; they never lead to another path.
#[cfg(windows)]
fn is_cloud_tag(tag: u32) -> bool {
    const IO_REPARSE_TAG_CLOUD: u32 = 0x9000_001A;
    const CLOUD_VARIANT_MASK: u32 = 0x0000_F000;
    const IO_REPARSE_TAG_ONEDRIVE: u32 = 0x8000_0021;
    (tag & !CLOUD_VARIANT_MASK) == IO_REPARSE_TAG_CLOUD || tag == IO_REPARSE_TAG_ONEDRIVE
}

#[cfg(windows)]
fn reparse_tag(file: &File) -> std::io::Result<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_TAG_INFO,
    };
    let mut info: FILE_ATTRIBUTE_TAG_INFO = unsafe { std::mem::zeroed() };
    let read = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileAttributeTagInfo,
            std::ptr::from_mut(&mut info).cast(),
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if read == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(info.ReparseTag)
}

#[cfg(windows)]
fn handle_information(
    file: &File,
) -> std::io::Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(info)
}

/// A short name can be handed to another file between the check and the open.
#[cfg(windows)]
fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buffer = vec![0u16; 512];
    loop {
        // Zero flags ask for the normalized DOS path, the form `canonicalize` returns.
        let length = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        } as usize;
        if length == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if length < buffer.len() {
            let path = std::ffi::OsString::from_wide(&buffer[..length]);
            let path = PathBuf::from(path);
            let text = path.to_string_lossy();
            checked_path(text.strip_prefix(r"\\?\").unwrap_or(&text))
                .map_err(std::io::Error::other)?;
            return Ok(path);
        }
        buffer.resize(length + 1, 0);
    }
}

#[cfg(windows)]
fn identity(file: &File) -> std::io::Result<(u64, u64)> {
    let info = handle_information(file)?;
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
    ))
}

#[cfg(windows)]
fn multiple_links(file: &File, _: &std::fs::Metadata) -> Result<bool, String> {
    let info = handle_information(file).map_err(|error| error.to_string())?;
    Ok(info.nNumberOfLinks != 1)
}

#[cfg(test)]
mod tests;
