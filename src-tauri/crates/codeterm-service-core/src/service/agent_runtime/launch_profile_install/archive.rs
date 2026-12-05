use codeterm_plugin::agent_runtime::install_validation;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub(super) const MAX_ENTRY: u64 = 512 * 1024 * 1024;
pub(super) const MAX_TOTAL: u64 = 2 * 1024 * 1024 * 1024;
pub(super) const MAX_ENTRIES: usize = 20_000;

fn relative(name: &str) -> Result<PathBuf, String> {
    let name = name.trim_start_matches("./").trim_end_matches('/');
    if name.is_empty()
        || name.len() > 1024
        || name.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.chars().any(char::is_control)
    {
        return Err("Unsafe archive path".into());
    }
    let mut path = PathBuf::new();
    for part in name.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.ends_with(['.', ' '])
            || install_validation::reserved_name(part)
            || matches!(
                part.split('.').next().unwrap_or("").to_uppercase().as_str(),
                "CONIN$" | "CONOUT$" | "COM¹" | "COM²" | "COM³" | "LPT¹" | "LPT²" | "LPT³"
            )
        {
            return Err("Unsafe archive path".into());
        }
        path.push(part);
    }
    Ok(path)
}

struct Entries {
    names: BTreeMap<String, String>,
    explicit: BTreeSet<String>,
    count: usize,
    total: u64,
}
impl Entries {
    fn new() -> Self {
        Self {
            names: BTreeMap::new(),
            explicit: BTreeSet::new(),
            count: 0,
            total: 0,
        }
    }
    fn add(&mut self, name: &str, size: u64) -> Result<PathBuf, String> {
        self.count += 1;
        if self.count > MAX_ENTRIES {
            return Err(format!(
                "Archive entry count {} exceeds limit {}",
                self.count, MAX_ENTRIES
            ));
        }
        if size > MAX_ENTRY {
            return Err(format!(
                "Archive entry size {size} bytes exceeds limit {MAX_ENTRY} bytes"
            ));
        }
        self.total = self
            .total
            .checked_add(size)
            .ok_or("Archive total size overflow")?;
        if self.total > MAX_TOTAL {
            return Err(format!(
                "Archive extracted size {} bytes exceeds limit {} bytes",
                self.total, MAX_TOTAL
            ));
        }
        let path = relative(name)?;
        let mut prefix = PathBuf::new();
        for part in path.components() {
            prefix.push(part.as_os_str());
            let original = prefix.to_string_lossy().replace('\\', "/");
            let key = original.to_lowercase();
            if self
                .names
                .get(&key)
                .is_some_and(|previous| previous != &original)
            {
                return Err("Conflicting archive paths".into());
            }
            self.names.insert(key, original);
        }
        if !self.explicit.insert(path.to_string_lossy().to_lowercase()) {
            return Err("Duplicate archive path".into());
        }
        Ok(path)
    }
}

fn write_entry(
    root: &Path,
    path: &Path,
    directory: bool,
    size: u64,
    executable: bool,
    input: &mut impl Read,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    let target = root.join(path);
    if directory {
        if size != 0 {
            return Err("Invalid archive directory".into());
        }
        fs::create_dir_all(target).map_err(|_| "Archive directory could not be created")?;
    } else {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| "Archive directory could not be created")?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)
            .map_err(|_| "Archive file could not be created")?;
        let mut copied = 0u64;
        let mut bounded = input.take(size + 1);
        let mut buffer = [0u8; 65536];
        loop {
            if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("Installation cancelled".into());
            }
            let n = bounded
                .read(&mut buffer)
                .map_err(|_| "Archive entry could not be read")?;
            if n == 0 {
                break;
            }
            file.write_all(&buffer[..n])
                .map_err(|_| "Archive file could not be saved")?;
            copied += n as u64;
        }
        if copied != size {
            return Err("Archive entry size mismatch".into());
        }
        file.flush()
            .map_err(|_| "Archive file could not be saved")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(if executable {
                0o700
            } else {
                0o600
            }))
            .map_err(|_| "Archive permissions could not be set")?;
        }
        #[cfg(not(unix))]
        let _ = executable;
    }
    Ok(())
}

struct Limited<'a, R> {
    inner: R,
    read: u64,
    cancelled: &'a std::sync::atomic::AtomicBool,
}
impl<R: Read> Read for Limited<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        const LIMIT: u64 = MAX_TOTAL + 64 * 1024 * 1024;
        if self.cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(std::io::Error::other("Installation cancelled"));
        }
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.read == LIMIT {
            let mut probe = [0u8; 1];
            return match self.inner.read(&mut probe)? {
                0 => Ok(0),
                _ => Err(std::io::Error::other("Archive decoded size exceeds limit")),
            };
        }
        let allowed = buffer.len().min((LIMIT - self.read) as usize);
        let n = self.inner.read(&mut buffer[..allowed])?;
        self.read += n as u64;
        Ok(n)
    }
}

fn pax_path(bytes: &[u8]) -> Result<Option<String>, String> {
    let mut remaining = bytes;
    let mut path = None;
    while !remaining.is_empty() {
        let space = remaining
            .iter()
            .position(|byte| *byte == b' ')
            .ok_or("Invalid PAX record")?;
        let len: usize = std::str::from_utf8(&remaining[..space])
            .map_err(|_| "Invalid PAX record")?
            .parse()
            .map_err(|_| "Invalid PAX record")?;
        if len <= space + 2 || len > remaining.len() || remaining[len - 1] != b'\n' {
            return Err("Invalid PAX record".into());
        }
        let record = std::str::from_utf8(&remaining[space + 1..len - 1])
            .map_err(|_| "Invalid PAX record")?;
        let (key, value) = record.split_once('=').ok_or("Invalid PAX record")?;
        if key == "path" {
            if path.replace(value.to_owned()).is_some() {
                return Err("Duplicate PAX path".into());
            }
        } else if !matches!(
            key,
            "mtime" | "atime" | "ctime" | "uid" | "gid" | "uname" | "gname" | "comment" | "charset"
        ) {
            return Err("Unsupported PAX entry metadata".into());
        }
        remaining = &remaining[len..];
    }
    Ok(path)
}

fn check_zip_count(source: &File) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};
    let mut source = source.try_clone().map_err(|_| "Invalid ZIP archive")?;
    let len = source.metadata().map_err(|_| "Invalid ZIP archive")?.len();
    let tail_len = len.min(65_557) as usize;
    source
        .seek(SeekFrom::End(-(tail_len as i64)))
        .map_err(|_| "Invalid ZIP archive")?;
    let mut tail = vec![0; tail_len];
    source
        .read_exact(&mut tail)
        .map_err(|_| "Invalid ZIP archive")?;
    let offset = tail
        .windows(4)
        .rposition(|bytes| bytes == b"PK\x05\x06")
        .ok_or("Invalid ZIP archive")?;
    if tail.len() < offset + 22 {
        return Err("Invalid ZIP archive".into());
    }
    let comment = u16::from_le_bytes([tail[offset + 20], tail[offset + 21]]) as usize;
    if offset + 22 + comment != tail.len() {
        return Err("Invalid ZIP archive".into());
    }
    let disk = u16::from_le_bytes([tail[offset + 4], tail[offset + 5]]);
    let central_disk = u16::from_le_bytes([tail[offset + 6], tail[offset + 7]]);
    let disk_count = u16::from_le_bytes([tail[offset + 8], tail[offset + 9]]);
    let count = u16::from_le_bytes([tail[offset + 10], tail[offset + 11]]) as usize;
    let central_size = u32::from_le_bytes(
        tail[offset + 12..offset + 16]
            .try_into()
            .map_err(|_| "Invalid ZIP archive")?,
    );
    let central_offset = u32::from_le_bytes(
        tail[offset + 16..offset + 20]
            .try_into()
            .map_err(|_| "Invalid ZIP archive")?,
    );
    if disk != 0
        || central_disk != 0
        || disk_count as usize != count
        || central_size == u32::MAX
        || central_offset == u32::MAX
    {
        return Err("Unsupported ZIP archive structure".into());
    }
    if count > MAX_ENTRIES {
        return Err(format!(
            "Archive entry count {count} exceeds limit {MAX_ENTRIES}"
        ));
    }
    Ok(())
}

pub(super) fn extract(
    archive_path: &Path,
    root: &Path,
    url_path: &str,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    let source = File::open(archive_path).map_err(|_| "Archive unavailable")?;
    let mut entries = Entries::new();
    if url_path.ends_with(".zip") {
        check_zip_count(&source)?;
        let mut archive = zip::ZipArchive::new(source).map_err(|_| "Invalid ZIP archive")?;
        if archive.len() > MAX_ENTRIES {
            return Err(format!(
                "Archive entry count {} exceeds limit {}",
                archive.len(),
                MAX_ENTRIES
            ));
        }
        for index in 0..archive.len() {
            if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("Installation cancelled".into());
            }
            let mut item = archive.by_index(index).map_err(|_| "Invalid ZIP entry")?;
            if item.is_symlink() {
                return Err("Archive links are not supported".into());
            }
            if let Some(mode) = item.unix_mode() {
                let kind = mode & 0o170000;
                if kind != 0 && kind != 0o100000 && kind != 0o040000 {
                    return Err("Unsupported archive entry type".into());
                }
            }
            let name = item.name().map_err(|_| "Invalid ZIP path")?.to_string();
            let size = item.size();
            let executable = item.unix_mode().is_some_and(|mode| mode & 0o111 != 0);
            let directory = item.is_dir();
            if item.unix_mode().is_some_and(|mode| {
                let kind = mode & 0o170000;
                (kind == 0o040000 && !directory) || (kind == 0o100000 && directory)
            }) {
                return Err("Conflicting archive entry type".into());
            }
            let path = entries.add(&name, size)?;
            write_entry(
                root, &path, directory, size, executable, &mut item, cancelled,
            )?;
        }
    } else {
        let reader: Box<dyn Read> = if url_path.ends_with(".tar.gz") || url_path.ends_with(".tgz") {
            Box::new(flate2::read::MultiGzDecoder::new(source))
        } else if url_path.ends_with(".tar") {
            Box::new(source)
        } else {
            return Err("Unsupported binary archive format".into());
        };
        let mut archive = tar::Archive::new(Limited {
            inner: reader,
            read: 0,
            cancelled,
        });
        let mut pending_path: Option<String> = None;
        for item in archive
            .entries()
            .map_err(|_| "Invalid tar archive")?
            .raw(true)
        {
            if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("Installation cancelled".into());
            }
            let mut item = item.map_err(|_| "Invalid tar entry")?;
            let kind = item.header().entry_type();
            if kind.is_pax_local_extensions()
                || kind.is_pax_global_extensions()
                || kind.is_gnu_longname()
            {
                entries.count += 1;
                if entries.count > MAX_ENTRIES || item.size() > 64 * 1024 || pending_path.is_some()
                {
                    return Err("Oversized or repeated archive metadata".into());
                }
                let mut metadata = Vec::new();
                item.read_to_end(&mut metadata)
                    .map_err(|_| "Invalid archive metadata")?;
                let metadata_path = if kind.is_gnu_longname() {
                    let value = metadata.strip_suffix(&[0]).unwrap_or(&metadata);
                    Some(
                        std::str::from_utf8(value)
                            .map_err(|_| "Invalid archive path")?
                            .to_owned(),
                    )
                } else {
                    pax_path(&metadata)?
                };
                if kind.is_pax_global_extensions() && metadata_path.is_some() {
                    return Err("Unsupported global PAX path".into());
                }
                pending_path = metadata_path;
                continue;
            }
            if !kind.is_file() && !kind.is_dir() {
                return Err("Unsupported archive entry type or link".into());
            }
            let name = if let Some(name) = pending_path.take() {
                name
            } else {
                item.path()
                    .map_err(|_| "Invalid tar path")?
                    .to_str()
                    .ok_or("Invalid tar path")?
                    .to_owned()
            };
            if name == "." || name == "./" {
                continue;
            }
            let size = item.size();
            let executable = item.header().mode().map_err(|_| "Invalid tar mode")? & 0o111 != 0;
            let path = entries.add(&name, size)?;
            write_entry(
                root,
                &path,
                kind.is_dir(),
                size,
                executable,
                &mut item,
                cancelled,
            )?;
        }
        if pending_path.is_some() {
            return Err("Orphan archive metadata".into());
        }
        let mut reader = archive.into_inner();
        std::io::copy(&mut reader, &mut std::io::sink())
            .map_err(|_| "Invalid or oversized tar stream")?;
    }
    Ok(())
}

pub(super) fn tree_hash(root: &Path) -> Result<String, String> {
    tree_hash_cancellable(root, &std::sync::atomic::AtomicBool::new(false))
}

pub(super) fn tree_hash_cancellable(
    root: &Path,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<String, String> {
    fn visit(
        root: &Path,
        dir: &Path,
        entries: &mut BTreeMap<String, Option<PathBuf>>,
        total: &mut u64,
    ) -> Result<(), String> {
        for entry in fs::read_dir(dir).map_err(|_| "Installed tree unavailable")? {
            let entry = entry.map_err(|_| "Installed tree unavailable")?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).map_err(|_| "Installed tree unavailable")?;
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "Invalid installed tree")?
                .to_str()
                .ok_or("Invalid installed tree")?
                .replace('\\', "/");
            super::archive::relative(&relative)?;
            if entries.len() >= MAX_ENTRIES {
                return Err("Installed tree exceeds entry limit".into());
            }
            if metadata.is_dir() {
                entries.insert(relative, None);
                visit(root, &path, entries, total)?;
            } else if metadata.is_file() {
                *total = total
                    .checked_add(metadata.len())
                    .ok_or("Installed tree too large")?;
                if metadata.len() > MAX_ENTRY || *total > MAX_TOTAL {
                    return Err("Installed tree exceeds resource limits".into());
                }
                entries.insert(relative, Some(path));
            } else {
                return Err("Unsafe installed tree entry".into());
            }
        }
        Ok(())
    }
    let mut entries = BTreeMap::new();
    visit(root, root, &mut entries, &mut 0)?;
    let mut digest = Sha256::new();
    for (name, path) in entries {
        if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("Installation cancelled".into());
        }
        digest.update((name.len() as u64).to_be_bytes());
        digest.update(name.as_bytes());
        let Some(path) = path else {
            digest.update([0]);
            continue;
        };
        digest.update([1]);
        let mut file = File::open(path).map_err(|_| "Installed tree unavailable")?;
        let metadata = file.metadata().map_err(|_| "Installed tree unavailable")?;
        digest.update(metadata.len().to_be_bytes());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            digest.update((metadata.permissions().mode() & 0o777).to_be_bytes());
        }
        let mut buffer = [0u8; 65536];
        loop {
            if cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("Installation cancelled".into());
            }
            let n = file
                .read(&mut buffer)
                .map_err(|_| "Installed tree unavailable")?;
            if n == 0 {
                break;
            }
            digest.update(&buffer[..n]);
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}

#[cfg(test)]
mod tests;
