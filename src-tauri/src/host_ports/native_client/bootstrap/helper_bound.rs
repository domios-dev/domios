//! How long a bootstrap helper may stay silent. A slow first run keeps reporting boot steps,
//! so launch and attach bound the silence between steps instead of guessing a total.

use codeterm_types::server_bootstrap::{last_diagnostic_line, progress_step};
use std::{future::Future, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader},
    sync::watch,
    time::{sleep_until, Instant},
};

#[derive(Clone, Copy, Debug)]
pub(super) enum HelperBound {
    /// One absolute limit, for operations whose total is already shared with other work.
    Fixed(Instant),
    /// Every reported step grants this much more time.
    Idle(Duration),
}

impl From<Instant> for HelperBound {
    fn from(deadline: Instant) -> Self {
        Self::Fixed(deadline)
    }
}

pub(super) struct BoundClock {
    deadline: Instant,
    idle: Option<Duration>,
}

impl BoundClock {
    /// Started only once the process exists: a first-run antivirus scan blocks process creation.
    pub(super) fn start(bound: HelperBound, now: Instant) -> Self {
        match bound {
            HelperBound::Fixed(deadline) => Self {
                deadline,
                idle: None,
            },
            HelperBound::Idle(idle) => Self {
                deadline: now + idle,
                idle: Some(idle),
            },
        }
    }

    pub(super) fn progressed(&mut self, now: Instant) {
        if let Some(idle) = self.idle {
            self.deadline = now + idle;
        }
    }

    #[cfg(test)]
    pub(super) fn deadline(&self) -> Instant {
        self.deadline
    }

    /// `None` means the bound elapsed before the work finished.
    pub(super) async fn run<F: Future>(
        &mut self,
        work: F,
        progress: &mut watch::Receiver<Option<String>>,
    ) -> Option<F::Output> {
        tokio::pin!(work);
        let mut reporting = true;
        loop {
            tokio::select! {
                biased;
                output = &mut work => return Some(output),
                changed = progress.changed(), if reporting => match changed {
                    Ok(()) => self.progressed(Instant::now()),
                    Err(_) => reporting = false,
                },
                () = sleep_until(self.deadline) => return None,
            }
        }
    }
}

const STDERR_LINE_BYTES: u64 = 4 * 1024;

/// Drains the helper's stderr: boot steps move the bound, any other last line is its stated cause.
pub(super) async fn follow_stderr(
    stderr: impl AsyncRead + Unpin,
    steps: watch::Sender<Option<String>>,
    mut on_step: impl FnMut(&str),
) -> Option<String> {
    let mut reader = BufReader::new(stderr);
    let mut line = Vec::new();
    let mut cause = None;
    loop {
        line.clear();
        match (&mut reader)
            .take(STDERR_LINE_BYTES)
            .read_until(b'\n', &mut line)
            .await
        {
            Ok(0) | Err(_) => return cause,
            Ok(_) => {
                if let Some(step) = progress_step(&String::from_utf8_lossy(&line)) {
                    on_step(step);
                    steps.send_replace(Some(step.to_owned()));
                } else if let Some(text) = last_diagnostic_line(&line) {
                    cause = Some(text);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_idle_bound_moves_with_reported_progress() {
        let start = Instant::now();
        let idle = Duration::from_secs(45);
        let mut clock = BoundClock::start(HelperBound::Idle(idle), start);
        assert_eq!(clock.deadline(), start + idle);
        let later = start + Duration::from_secs(40);
        clock.progressed(later);
        assert_eq!(clock.deadline(), later + idle);

        let mut fixed = BoundClock::start(HelperBound::Fixed(start + idle), later);
        fixed.progressed(later);
        assert_eq!(fixed.deadline(), start + idle);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_but_progressing_helper_outlives_the_idle_bound_and_silence_does_not() {
        let idle = Duration::from_secs(45);
        let (steps, mut progress) = watch::channel(None);
        let (done, finished) = tokio::sync::oneshot::channel::<()>();
        let reporter = tokio::spawn(async move {
            for step in 0..4 {
                tokio::time::sleep(Duration::from_secs(40)).await;
                steps.send(Some(step.to_string())).unwrap();
            }
            done.send(()).unwrap();
            steps
        });
        let mut clock = BoundClock::start(HelperBound::Idle(idle), Instant::now());
        assert!(clock.run(finished, &mut progress).await.is_some());
        let _steps = reporter.await.unwrap();
        let silent = std::future::pending::<()>();
        assert!(clock.run(silent, &mut progress).await.is_none());
    }
}
