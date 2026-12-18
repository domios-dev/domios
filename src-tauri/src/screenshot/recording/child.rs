//! Supervises an external recorder process: one thread waits for it, a stop escalates until it exits.

use std::io::Write;
use std::process::{Child, Output};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use super::Stop;

const SIGINT: i32 = 2;
const SIGKILL: i32 = 9;

extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}

/// `goodbye` is what the recorder reads on stdin to finish its file; signals follow only if it does not.
pub(super) fn supervise(
    mut child: Child,
    goodbye: &'static [u8],
    on_exit: impl FnOnce(std::io::Result<Output>) + Send + 'static,
) -> Result<Stop, String> {
    let pid = child.id() as i32;
    // Held here so the recorder never reads end-of-file while it is meant to keep running.
    let mut stdin = child.stdin.take();
    let (exited_tx, exited_rx) = mpsc::channel::<()>();
    std::thread::Builder::new()
        .name("domios-recorder-wait".into())
        .spawn(move || {
            let output = child.wait_with_output();
            let _ = exited_tx.send(());
            on_exit(output);
        })
        .map_err(|err| format!("Could not supervise the recorder: {err}"))?;

    Ok(Box::new(move || {
        std::thread::spawn(move || {
            if let Some(mut pipe) = stdin.take() {
                let _ = pipe.write_all(goodbye);
            }
            let still_running = |grace: u64| {
                exited_rx.recv_timeout(Duration::from_secs(grace)) == Err(RecvTimeoutError::Timeout)
            };
            if still_running(3) {
                // SAFETY: the child has not been reaped yet, so the pid is still ours.
                unsafe { kill(pid, SIGINT) };
                if still_running(10) {
                    // SAFETY: as above.
                    unsafe { kill(pid, SIGKILL) };
                }
            }
        });
    }))
}
