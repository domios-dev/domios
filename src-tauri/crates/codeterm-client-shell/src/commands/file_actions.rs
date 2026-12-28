use std::path::Path;
use std::process::Command;

fn reveal_disk_path(path: &str) -> String {
    let clean = codeterm_paths::strip_verbatim_prefix(path);
    let drive = clean.as_bytes().get(0..4).is_some_and(|part| {
        part[0] == b'/'
            && part[1].is_ascii_alphabetic()
            && part[2] == b':'
            && matches!(part[3], b'/' | b'\\')
    });
    if cfg!(windows) && drive {
        clean[1..].to_owned()
    } else {
        clean
    }
}

#[cfg_attr(any(target_os = "windows", target_os = "macos"), allow(dead_code))]
pub(crate) fn linux_show_items_args(path: &Path) -> Option<Vec<String>> {
    let file_uri = url::Url::from_file_path(path).ok()?;
    let escaped = file_uri.as_str().replace('\'', "%27");
    Some(vec![
        "call".into(),
        "--session".into(),
        "--dest".into(),
        "org.freedesktop.FileManager1".into(),
        "--object-path".into(),
        "/org/freedesktop/FileManager1".into(),
        "--method".into(),
        "org.freedesktop.FileManager1.ShowItems".into(),
        format!("['{escaped}']"),
        String::new(),
    ])
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn windows_select_raw_arg(raw_path: &str) -> Result<String, String> {
    let clean = codeterm_paths::strip_verbatim_prefix(raw_path).replace('/', "\\");
    if clean.is_empty() || clean.contains('"') || clean.chars().any(char::is_control) {
        return Err("Invalid file path for Explorer reveal".into());
    }
    Ok(format!("/select,\"{clean}\""))
}

#[cfg(target_os = "windows")]
fn spawn_reveal_for_os(clean_path: &str, _path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let raw_arg = windows_select_raw_arg(clean_path)?;
    let mut command = Command::new("explorer.exe");
    codeterm_util::process_util::no_window_std(&mut command);
    command
        .raw_arg(raw_arg)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Unable to reveal file: {error}"))
}

#[cfg(target_os = "macos")]
fn spawn_reveal_for_os(clean_path: &str, _path: &Path) -> Result<(), String> {
    let mut command = Command::new("open");
    command
        .args(["-R", clean_path])
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Unable to reveal file: {error}"))
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn spawn_reveal_for_os(_clean_path: &str, path: &Path) -> Result<(), String> {
    use std::process::Stdio;

    if let Some(args) = linux_show_items_args(path) {
        let dbus_ok = Command::new("gdbus")
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        if dbus_ok {
            return Ok(());
        }
    }

    let parent = path
        .parent()
        .ok_or_else(|| "File has no parent directory".to_string())?;
    Command::new("xdg-open")
        .arg(parent.to_string_lossy().into_owned())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Unable to reveal file: {error}"))
}

#[tauri::command]
pub async fn reveal_file(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let clean = reveal_disk_path(&path);
        let target = Path::new(&clean);
        if !target.is_absolute() || !target.exists() {
            return Err("File is no longer available".into());
        }
        spawn_reveal_for_os(&clean, target)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests;
