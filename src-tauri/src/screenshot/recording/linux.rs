//! X11 recording through the system `ffmpeg`; Wayland has no capture path without a portal stream.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::lifecycle::Recorder;
use super::plan::{BITRATE, FRAME_RATE, MAX_SECONDS};
use super::{CaptureArea, Done};

pub(super) const EXTENSION: &str = "mp4";

fn find_ffmpeg() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join("ffmpeg"))
        .find(|candidate| candidate.is_file())
}

pub(super) fn unavailable_reason() -> Option<String> {
    if super::super::linux_capture::is_wayland() {
        return Some("Screen recording is not available on Wayland yet.".into());
    }
    if find_ffmpeg().is_none() {
        return Some("Install ffmpeg to record the screen.".into());
    }
    None
}

pub(super) fn start(
    area: &CaptureArea,
    path: &Path,
    done: Done,
) -> Result<Box<dyn Recorder>, String> {
    let ffmpeg = find_ffmpeg().ok_or_else(|| "Install ffmpeg to record the screen.".to_string())?;
    let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0.0".into());
    let rect = area.screen;
    let (width, height) = area.output;
    let mut command = Command::new(ffmpeg);
    command
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(["-f", "x11grab", "-draw_mouse", "1"])
        .args(["-framerate", &FRAME_RATE.to_string()])
        .args(["-video_size", &format!("{}x{}", rect.width, rect.height)])
        .args(["-i", &format!("{display}+{},{}", rect.x, rect.y)])
        .args(["-t", &MAX_SECONDS.to_string()])
        .args(["-vf", &format!("scale={width}:{height}")])
        .args(["-c:v", "libx264", "-preset", "veryfast"])
        .args(["-pix_fmt", "yuv420p"])
        .args(["-b:v", &BITRATE.to_string()])
        .args(["-maxrate", &BITRATE.to_string()])
        .args(["-bufsize", &(BITRATE * 2).to_string()])
        .args(["-movflags", "+faststart"])
        .arg(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let path = path.to_path_buf();
    super::child::supervise(command, b"q", move |output| {
        done(match output {
            Ok(out) if out.status.success() => Ok(path),
            Ok(out) => Err(String::from_utf8_lossy(&out.stderr)
                .lines()
                .last()
                .map_or_else(
                    || format!("ffmpeg ended with {}", out.status),
                    |line| format!("ffmpeg: {line}"),
                )),
            Err(err) => Err(format!("ffmpeg: {err}")),
        });
    })
}
