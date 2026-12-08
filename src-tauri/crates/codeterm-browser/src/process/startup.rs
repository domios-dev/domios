//! Merges the two readiness sources: the output scanner and the profile's `DevToolsActivePort`.

use super::ProcessExit;
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;

pub(super) type OutputSignal = Result<Result<String, String>, oneshot::error::RecvError>;

#[cfg_attr(not(windows), allow(dead_code))] // only Windows constructs one
pub(super) struct PortWatch {
    pub endpoint: oneshot::Receiver<String>,
    #[cfg(windows)]
    _cancel: codeterm_util::windows_watch::WatchCancel,
}

/// With a port watch, closed output stays pending while the owned tree can still publish a port.
pub(super) async fn startup_signal(
    mut ready: oneshot::Receiver<Result<String, String>>,
    port: Option<PortWatch>,
    mut exit: watch::Receiver<Option<ProcessExit>>,
    until: Instant,
) -> OutputSignal {
    let Some(mut port) = port else {
        return ready.await;
    };
    let mut port_open = true;
    let mut closed: Option<String> = None;
    loop {
        tokio::select! {
            endpoint = &mut port.endpoint, if port_open => match endpoint {
                Ok(endpoint) => return Ok(Ok(endpoint)),
                Err(_) => port_open = false,
            },
            output = &mut ready, if closed.is_none() => match output {
                Ok(Err(output)) => closed = Some(output),
                other => return other,
            },
            _ = exit.wait_for(Option::is_some), if closed.is_some() => break,
            _ = tokio::time::sleep_until(until), if closed.is_some() => break,
        }
    }
    Ok(Err(closed.unwrap_or_default()))
}

#[cfg(windows)]
pub(super) fn watch_port_file(args: &[String], deadline: std::time::Duration) -> Option<PortWatch> {
    use super::readiness::{port_file_endpoint, profile_dir};
    use codeterm_util::windows_watch::{DirWatch, Wake};

    let dir = profile_dir(args)?;
    let (watch, cancel) = match DirWatch::new(&dir) {
        Ok(watch) => watch,
        Err(error) => {
            log::warn!("[browser-process] cannot watch the browser profile: {error}");
            return None;
        }
    };
    let path = dir.join("DevToolsActivePort");
    let previous = std::fs::read_to_string(&path).ok();
    let (found, endpoint) = oneshot::channel();
    let until = std::time::Instant::now() + deadline;
    tokio::task::spawn_blocking(move || loop {
        let current = std::fs::read_to_string(&path).ok();
        if let Some(endpoint) = port_file_endpoint(previous.as_deref(), current.as_deref()) {
            let _ = found.send(endpoint);
            return;
        }
        let remaining = until.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() || !matches!(watch.wait(remaining), Ok(Wake::Changed)) {
            return;
        }
    });
    Some(PortWatch {
        endpoint,
        _cancel: cancel,
    })
}

#[cfg(not(windows))]
pub(super) fn watch_port_file(
    _args: &[String],
    _deadline: std::time::Duration,
) -> Option<PortWatch> {
    None
}
