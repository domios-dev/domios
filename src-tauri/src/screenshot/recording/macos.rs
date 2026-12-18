//! macOS recording through the built-in `screencapture`, which encodes in its own process.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::plan::MAX_SECONDS;
use super::{CaptureArea, Done, Stop};

pub(super) const EXTENSION: &str = "mov";
/// Above this the chat preview refuses the clip, so it is re-encoded smaller.
const PREVIEW_LIMIT_BYTES: u64 = 45 * 1024 * 1024;

pub(super) fn unavailable_reason() -> Option<String> {
    None
}

/// Retina captures carry no bitrate control, so long ones are converted with the system encoder.
fn fit_preview(path: PathBuf) -> PathBuf {
    let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    if size <= PREVIEW_LIMIT_BYTES {
        return path;
    }
    let smaller = path.with_extension("mp4");
    let converted = Command::new("/usr/bin/avconvert")
        .args(["--preset", "Preset1280x720", "--source"])
        .arg(&path)
        .arg("--output")
        .arg(&smaller)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if converted {
        let _ = std::fs::remove_file(&path);
        smaller
    } else {
        path
    }
}

pub(super) fn start(area: &CaptureArea, path: &Path, done: Done) -> Result<Stop, String> {
    let (x, y, width, height) = area
        .points
        .ok_or_else(|| "The display layout is unknown; try again.".to_string())?;
    let child = Command::new("/usr/sbin/screencapture")
        .args(["-v", "-x", "-C"])
        .args(["-V", &MAX_SECONDS.to_string()])
        .arg(format!(
            "-R{},{},{},{}",
            x.round(),
            y.round(),
            width.round(),
            height.round()
        ))
        .arg(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("Could not start screen recording: {err}"))?;

    let path = path.to_path_buf();
    super::child::supervise(child, b"\n", move |output| {
        let written = std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 0);
        if written {
            done(Ok(fit_preview(path)));
            return;
        }
        let message = match output {
            Ok(out) => String::from_utf8_lossy(&out.stderr).trim().to_owned(),
            Err(err) => err.to_string(),
        };
        done(Err(if message.is_empty() {
            "macOS did not save the recording.".into()
        } else {
            message
        }));
    })
}
