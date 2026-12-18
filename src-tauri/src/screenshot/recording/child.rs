//! An external recorder process: one long-lived thread spawns it and waits, a stop escalates until
//! it exits, and it never outlives the app.

use std::io::Write;
use std::process::{ChildStdin, Command, Output};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use super::lifecycle::{Latch, Recorder};

const SIGINT: i32 = 2;
const SIGKILL: i32 = 9;

extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}

#[cfg(target_os = "linux")]
fn die_with_parent(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    const PR_SET_PDEATHSIG: i32 = 1;
    extern "C" {
        fn prctl(option: i32, ...) -> i32;
    }
    // SAFETY: prctl is async-signal-safe and only changes the forked child.
    unsafe {
        command.pre_exec(|| {
            if prctl(PR_SET_PDEATHSIG, SIGKILL as std::ffi::c_ulong) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn die_with_parent(_command: &mut Command) {}

/// macOS has no parent-death signal, so a shell blocked on a pipe from us ends `pid` when it closes.
#[cfg(target_os = "macos")]
pub(super) struct Guardian(Option<std::process::Child>);

#[cfg(target_os = "macos")]
pub(super) fn guard(pid: u32) -> Guardian {
    use std::process::Stdio;
    const SCRIPT: &str = r#"read -r _; kill -INT "$0" || exit 0; sleep 3; kill -KILL "$0""#;
    let shell = Command::new("/bin/sh")
        .args(["-c", SCRIPT, &pid.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Err(err) = &shell {
        log::warn!("[screen-recording] no guardian for the recorder: {err}");
    }
    Guardian(shell.ok())
}

#[cfg(target_os = "macos")]
impl Drop for Guardian {
    fn drop(&mut self) {
        if let Some(mut shell) = self.0.take() {
            // Killed before its pipe closes, so it never signals a pid that is already gone.
            let _ = shell.kill();
            let _ = shell.wait();
        }
    }
}

struct ChildRecorder {
    pid: i32,
    stdin: Option<ChildStdin>,
    goodbye: &'static [u8],
    reaped: Arc<Latch>,
}

impl Recorder for ChildRecorder {
    fn stop(&mut self) {
        // The pipe doubles as the once-only marker: it is held until the first stop.
        let Some(mut pipe) = self.stdin.take() else {
            return;
        };
        let (pid, goodbye, reaped) = (self.pid, self.goodbye, self.reaped.clone());
        std::thread::spawn(move || {
            let _ = pipe.write_all(goodbye);
            drop(pipe);
            if !reaped.wait(Duration::from_secs(3)) {
                // SAFETY: the child has not been reaped, so the pid is still ours.
                unsafe { kill(pid, SIGINT) };
                if !reaped.wait(Duration::from_secs(10)) {
                    // SAFETY: as above.
                    unsafe { kill(pid, SIGKILL) };
                }
            }
        });
    }

    fn kill(&mut self) {
        if !self.reaped.is_open() {
            // SAFETY: the child has not been reaped, so the pid is still ours.
            unsafe { kill(self.pid, SIGKILL) };
        }
    }
}

/// `goodbye` is what the recorder reads on stdin to finish its file; signals follow only if it does
/// not. `command` must pipe stdin.
pub(super) fn supervise(
    mut command: Command,
    goodbye: &'static [u8],
    on_exit: impl FnOnce(std::io::Result<Output>) + Send + 'static,
) -> Result<Box<dyn Recorder>, String> {
    die_with_parent(&mut command);
    let reaped = Arc::new(Latch::default());
    let waiter_reaped = reaped.clone();
    let (started_tx, started_rx) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("domios-recorder-wait".into())
        .spawn(move || {
            // Spawned here: Linux ties the parent-death signal to the spawning thread.
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(err) => {
                    let _ = started_tx.send(Err(err.to_string()));
                    return;
                }
            };
            #[cfg(target_os = "macos")]
            let guardian = guard(child.id());
            // Held by the caller so the recorder never reads end-of-file while it should run.
            let _ = started_tx.send(Ok((child.id() as i32, child.stdin.take())));
            let output = child.wait_with_output();
            #[cfg(target_os = "macos")]
            drop(guardian);
            waiter_reaped.open();
            on_exit(output);
        })
        .map_err(|err| format!("Could not supervise the recorder: {err}"))?;

    let (pid, stdin) = started_rx
        .recv()
        .map_err(|_| "The recorder stopped unexpectedly.".to_string())?
        .map_err(|err| format!("Could not start screen recording: {err}"))?;
    Ok(Box::new(ChildRecorder {
        pid,
        stdin,
        goodbye,
        reaped,
    }))
}
