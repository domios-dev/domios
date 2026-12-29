use codeterm_update::holders::{HolderJobQuery, JobMembership};
use std::time::{Duration, Instant};

type Answer = Result<Vec<JobMembership>, String>;
type Request = (HolderJobQuery, std::sync::mpsc::SyncSender<Answer>);

pub(super) struct Port {
    requests: tokio::sync::mpsc::Sender<Request>,
    deadline: Instant,
}

impl Port {
    pub(super) fn ask(&self, query: HolderJobQuery) -> Answer {
        let remaining = self
            .deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_secs(10));
        if remaining.is_zero() {
            return Err("update ownership inspection deadline".into());
        }
        let (answer, received) = std::sync::mpsc::sync_channel(1);
        self.requests
            .blocking_send((query, answer))
            .map_err(|_| "update ownership inspection closed")?;
        received
            .recv_timeout(remaining)
            .map_err(|_| "update ownership inspection did not answer".to_owned())?
    }
}

pub(super) async fn with_port<T: Send + 'static>(
    stop: &dyn crate::application_host::ServerStop,
    work: impl FnOnce(Port) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (requests, mut received) = tokio::sync::mpsc::channel::<Request>(1);
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut worker = tokio::task::spawn_blocking(move || work(Port { requests, deadline }));
    loop {
        tokio::select! {
            result = &mut worker => return result.map_err(|error| error.to_string())?,
            Some((query, answer)) = received.recv() => {
                let remaining = deadline.saturating_duration_since(Instant::now()).min(Duration::from_secs(10));
                let result = tokio::time::timeout(remaining, stop.inspect_install_job(query)).await
                    .unwrap_or_else(|_| Err("update ownership inspection deadline".into()));
                let _ = answer.send(result);
            }
        }
    }
}

#[cfg(test)]
mod tests;
