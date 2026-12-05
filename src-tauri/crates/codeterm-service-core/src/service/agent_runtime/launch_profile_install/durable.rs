use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
};

fn sync_file_handle(file: &File) -> Result<(), String> {
    file.sync_all()
        .map_err(|error| format!("Install file sync failed: {error}"))?;
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC) } == -1 {
            return Err(format!(
                "Install file full sync failed: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}

pub(super) fn sync_dir(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let dir = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    };
    #[cfg(not(windows))]
    let dir = File::open(path);
    dir.and_then(|file| file.sync_all()).map_err(|error| {
        format!(
            "Install directory sync unavailable for {}: {error}",
            path.display()
        )
    })
}

pub(super) fn sync_file(path: &Path) -> Result<(), String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|error| format!("Install file sync unavailable: {error}"))?;
    sync_file_handle(&file)
}

pub(super) fn sync_tree(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "Install tree unavailable")?;
    if metadata.file_type().is_symlink() {
        return Err("Install tree contains a link".into());
    }
    if metadata.is_file() {
        return sync_file(path);
    }
    if !metadata.is_dir() {
        return Err("Install tree contains an unsupported entry".into());
    }
    for entry in fs::read_dir(path).map_err(|_| "Install tree unavailable")? {
        sync_tree(&entry.map_err(|_| "Install tree unavailable")?.path())?;
    }
    sync_dir(path)
}

pub(super) fn sync_parents(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors().take(5) {
        if ancestor.parent().is_none() {
            break;
        }
        sync_dir(ancestor)?;
    }
    Ok(())
}

#[cfg(windows)]
fn move_file(from: &Path, to: &Path, replace: bool) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    let flags = MOVEFILE_WRITE_THROUGH
        | if replace {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), flags) } == 0 {
        return Err(format!(
            "Install publication move failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

pub(super) fn write(path: &Path, bytes: &[u8], replace: bool) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("Install publication directory unavailable")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("Install temporary file unavailable: {error}"))?;
    if replace {
        if let Ok(metadata) = fs::metadata(path) {
            temporary
                .as_file()
                .set_permissions(metadata.permissions())
                .map_err(|_| "Install permissions unavailable")?;
        }
    }
    temporary
        .write_all(bytes)
        .map_err(|_| "Install publication write failed")?;
    sync_file_handle(temporary.as_file())?;
    #[cfg(windows)]
    {
        let temp_path = temporary.into_temp_path();
        move_file(&temp_path, path, replace)?;
    }
    #[cfg(not(windows))]
    {
        if replace {
            temporary
                .persist(path)
                .map_err(|error| format!("Install publication move failed: {}", error.error))?;
        } else {
            temporary
                .persist_noclobber(path)
                .map_err(|error| format!("Install publication move failed: {}", error.error))?;
        }
    }
    sync_dir(parent)
}

pub(super) fn clear_journal(path: &Path, operation: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("Install publication directory unavailable")?;
    let settled = parent.join(format!(
        ".install-settled-{operation}-{}.json",
        uuid::Uuid::new_v4()
    ));
    #[cfg(windows)]
    move_file(path, &settled, false)?;
    #[cfg(not(windows))]
    {
        fs::hard_link(path, &settled)
            .map_err(|error| format!("Install journal settlement failed: {error}"))?;
        sync_dir(parent)?;
        fs::remove_file(path)
            .map_err(|error| format!("Install journal settlement failed: {error}"))?;
    }
    sync_dir(parent)?;
    fs::remove_file(settled).map_err(|error| format!("Install journal cleanup failed: {error}"))?;
    sync_dir(parent)
}
