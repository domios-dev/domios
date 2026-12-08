use super::*;
use tokio::sync::watch;

use super::start_recovery::{classify_failure, Effect, Event, Phase};
use std::sync::atomic::AtomicU32;

/// Bounds a wait for the server to come back; server events, never this timer, end a healthy wait.
const SERVER_WAIT_DEADLINE: Duration = Duration::from_secs(180);

pub(super) struct RecoveryOwner {
    current: watch::Sender<Option<Arc<()>>>,
    completion: parking_lot::Mutex<Option<watch::Receiver<bool>>>,
    incident: parking_lot::Mutex<Incident>,
    root: watch::Sender<RootOutcome>,
    manual_retries: AtomicU32,
}

impl Default for RecoveryOwner {
    fn default() -> Self {
        Self {
            current: watch::channel(None).0,
            completion: parking_lot::Mutex::new(None),
            incident: Default::default(),
            root: watch::channel(RootOutcome::Pending).0,
            manual_retries: AtomicU32::new(0),
        }
    }
}

struct Lease {
    identity: Arc<()>,
    changes: watch::Receiver<Option<Arc<()>>>,
    finished: watch::Sender<bool>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.finished.send_replace(true);
    }
}

impl RecoveryOwner {
    fn owns(&self, identity: &Arc<()>) -> bool {
        self.current
            .borrow()
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, identity))
    }

    fn begin(&self) -> Lease {
        let identity = Arc::new(());
        let mut completion = self.completion.lock();
        let (finished, receiver) = watch::channel(false);
        let _ = self.current.send_replace(Some(identity.clone()));
        *completion = Some(receiver);
        Lease {
            identity,
            changes: self.current.subscribe(),
            finished,
        }
    }

    fn cancel(&self) {
        let _ = self.cancel_pending();
    }

    fn cancel_pending(&self) -> Option<watch::Receiver<bool>> {
        let completion = self.completion.lock();
        let _ = self.current.send_replace(None);
        completion.clone()
    }
}

impl Lease {
    fn current(&self) -> bool {
        self.changes
            .borrow()
            .as_ref()
            .is_some_and(|identity| Arc::ptr_eq(identity, &self.identity))
    }

    async fn cancelled(&self, mut exit: watch::Receiver<bool>) {
        let mut changes = self.changes.clone();
        loop {
            if !self.current() || *exit.borrow_and_update() {
                return;
            }
            tokio::select! {
                result = changes.changed() => if result.is_err() { return; },
                result = exit.changed() => if result.is_err() { return; },
            }
        }
    }
}

const MAX_AUTOMATIC_ATTEMPTS: u8 = 2;

#[derive(Default)]
struct Incident {
    running: bool,
    /// A transient failure is waiting for a server event; new failures join that wait.
    waiting: bool,
    exhausted: bool,
    attempt: u8,
    after_navigation: u64,
}

#[derive(Clone)]
enum RootOutcome {
    Pending,
    Ready,
    Failed(FrontendFailure),
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Recover,
    Join,
    ShowFailure,
}

impl Incident {
    fn failure(&mut self, code: FailureCode) -> Decision {
        if self.running || self.waiting {
            Decision::Join
        } else if self.exhausted || !code.recoverable() {
            Decision::ShowFailure
        } else {
            self.running = true;
            Decision::Recover
        }
    }

    fn accepts_root(&self, navigation: u64) -> bool {
        self.running && navigation > self.after_navigation
    }

    fn next_attempt(&mut self, retryable: bool) -> Option<u8> {
        if !retryable || self.attempt >= MAX_AUTOMATIC_ATTEMPTS {
            self.running = false;
            self.exhausted = true;
            return None;
        }
        self.attempt += 1;
        Some(self.attempt)
    }
}

pub(super) fn recover_before_failure(
    app: &codeterm_client_shell::app_runtime::AppHandle,
    code: FailureCode,
    reason: &str,
) -> bool {
    if crate::crash::exit::is_client_exit_pending() {
        return true;
    }
    let Some(supervisor) = app.try_state::<ShellSupervisor>() else {
        return false;
    };
    let owner = &supervisor.reconnect;
    let mut incident = owner.incident.lock();
    match incident.failure(code) {
        Decision::ShowFailure => false,
        Decision::Join => {
            owner
                .root
                .send_replace(RootOutcome::Failed(FrontendFailure::new(code, reason)));
            true
        }
        Decision::Recover => {
            let lease = owner.begin();
            drop(incident);
            let app = app.clone();
            let failure = FrontendFailure::new(code, reason);
            tauri::async_runtime::spawn(run(app, lease, failure));
            true
        }
    }
}

async fn root_outcome(events: &mut watch::Receiver<RootOutcome>) -> Result<(), FrontendFailure> {
    loop {
        match events.borrow_and_update().clone() {
            RootOutcome::Ready => return Ok(()),
            RootOutcome::Failed(failure) => return Err(failure),
            RootOutcome::Pending => {}
        }
        events.changed().await.map_err(|_| {
            FrontendFailure::new(
                FailureCode::ReconnectFailed,
                "Root acknowledgement channel closed",
            )
        })?;
    }
}

async fn run(
    app: codeterm_client_shell::app_runtime::AppHandle,
    lease: Lease,
    mut failure: FrontendFailure,
) {
    let mut events = app.state::<ShellSupervisor>().reconnect.root.subscribe();
    loop {
        if !lease.current() || crate::crash::exit::is_client_exit_pending() {
            return;
        }
        let attempt = {
            let supervisor = app.state::<ShellSupervisor>();
            let mut incident = supervisor.reconnect.incident.lock();
            incident.after_navigation = supervisor.navigation.load(Ordering::Acquire);
            incident.next_attempt(failure.code.recoverable())
        };
        let Some(attempt) = attempt else {
            break;
        };
        app.state::<ShellSupervisor>()
            .reconnect
            .root
            .send_replace(RootOutcome::Pending);
        failure
            .code
            .record_attempt(attempt, "started", &failure.reason);
        let operation = async {
            run_on_main_thread(app.clone(), |handle| surfaces::show_reconnecting(&handle))
                .await
                .map_err(|reason| {
                    FailureCode::RecoveryNavigationFailed.record(&reason);
                    FrontendFailure::new(FailureCode::RecoveryNavigationFailed, reason)
                })?;
            recovery::retry_once(app.clone(), attempt == MAX_AUTOMATIC_ATTEMPTS, false)
                .await
                .inspect_err(|error| {
                    error.code.record(&error.reason);
                })?;
            root_outcome(&mut events).await
        };
        let result = tokio::select! {
            biased;
            _ = lease.cancelled(crate::crash::exit::subscribe_client_exit()) => {
                failure.code.record_attempt(attempt, "cancelled", "Recovery owner retired");
                return;
            },
            result = tokio::time::timeout(Duration::from_secs(60), operation) => {
                result.unwrap_or_else(|_| {
                    let reason = "Automatic recovery exceeded its failure deadline";
                    FailureCode::AutomaticRecoveryDeadline.record(reason);
                    Err(FrontendFailure::new(FailureCode::AutomaticRecoveryDeadline, reason))
                })
            },
        };
        if !lease.current() {
            return;
        }
        match result {
            Ok(()) => {
                failure
                    .code
                    .record_attempt(attempt, "recovered", "Root render acknowledged");
                reset(&app);
                return;
            }
            Err(error) => {
                error.code.record_attempt(attempt, "failed", &error.reason);
                failure = error;
            }
        }
    }
    let attempts = app
        .state::<ShellSupervisor>()
        .reconnect
        .incident
        .lock()
        .attempt;
    failure
        .code
        .record_attempt(attempts, "exhausted", &failure.reason);
    let (phase, effect) = Phase::after_failure(classify_failure(&failure));
    drive(app, lease, phase, effect, Some(failure), None).await;
}

/// Retry always starts a new attempt and shows it: progress first, then success, a wait or the new reason.
pub(super) fn retry_now(app: &codeterm_client_shell::app_runtime::AppHandle) {
    cancel(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(reason) = cancel_and_wait(&app).await {
            let failure = FrontendFailure::new(FailureCode::RetryCancellationFailed, reason);
            let identity = app
                .state::<ShellSupervisor>()
                .reconnect
                .begin()
                .identity
                .clone();
            show_failure(app, identity, failure, None).await;
            return;
        }
        reset(&app);
        let (lease, retry) = {
            let supervisor = app.state::<ShellSupervisor>();
            let owner = &supervisor.reconnect;
            let retry = owner
                .manual_retries
                .fetch_add(1, Ordering::AcqRel)
                .saturating_add(1);
            (owner.begin(), retry)
        };
        let (phase, effect) = Phase::Failed.step(Event::Retry);
        drive(app, lease, phase, effect, None, Some(retry)).await;
    });
}

type Attempt =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), FrontendFailure>> + Send>>;

async fn attempt_result(attempt: &mut Option<Attempt>) -> Result<(), FrontendFailure> {
    match attempt {
        Some(attempt) => attempt.await,
        None => std::future::pending().await,
    }
}

async fn next_signal(signals: &mut Option<server_signals::ServerSignals>) -> Option<()> {
    match signals {
        Some(signals) => signals.next().await,
        None => std::future::pending().await,
    }
}

async fn open_signals(
    app: &codeterm_client_shell::app_runtime::AppHandle,
) -> Option<server_signals::ServerSignals> {
    let targets = crate::host_ports::native_client::recovery_signal_paths(app);
    match tokio::task::spawn_blocking(move || server_signals::ServerSignals::watch(targets)).await {
        Ok(Ok(signals)) => Some(signals),
        Ok(Err(reason)) => {
            log::warn!(
                "[frontend-shell] server events unavailable; only Retry ends this wait: {reason}"
            );
            None
        }
        Err(error) => {
            log::warn!("[frontend-shell] server event watcher task failed: {error}");
            None
        }
    }
}

/// Runs `start_recovery` until it recovers, shows a reason, or a newer owner retires this lease.
async fn drive(
    app: codeterm_client_shell::app_runtime::AppHandle,
    lease: Lease,
    mut phase: Phase,
    mut effect: Effect,
    mut last: Option<FrontendFailure>,
    retry: Option<u32>,
) {
    let mut signals = None;
    let mut attempt: Option<Attempt> = None;
    let mut waiting_shown = false;
    let deadline = tokio::time::sleep(SERVER_WAIT_DEADLINE);
    tokio::pin!(deadline);
    loop {
        match effect {
            Effect::Nothing => {}
            Effect::StartAttempt { progress } => {
                let shown = if progress {
                    waiting_shown = false;
                    run_on_main_thread(app.clone(), |handle| surfaces::show_reconnecting(&handle))
                        .await
                } else {
                    Ok(())
                };
                match shown {
                    Ok(()) => {
                        let attempt_future = recovery::retry_once(app.clone(), false, progress);
                        attempt = Some(Box::pin(attempt_future));
                    }
                    Err(reason) => {
                        last = Some(FrontendFailure::new(
                            FailureCode::RecoveryNavigationFailed,
                            reason,
                        ));
                        (phase, effect) = (Phase::Failed, Effect::ShowFailure);
                        continue;
                    }
                }
            }
            Effect::ShowWaiting(cause) => {
                app.state::<ShellSupervisor>()
                    .reconnect
                    .incident
                    .lock()
                    .waiting = true;
                log::debug!("[frontend-shell] waiting for the server: {cause:?}");
                if !waiting_shown {
                    let shown =
                        run_on_main_thread(app.clone(), |handle| surfaces::show_waiting(&handle))
                            .await;
                    waiting_shown = shown.is_ok();
                    if let Err(reason) = shown {
                        log::debug!("[frontend-shell] waiting surface failed: {reason}");
                    }
                }
                if signals.is_none() {
                    signals = open_signals(&app).await;
                    // A change between the failed attempt and arming the watch left no event; check once now.
                    if signals.is_some() {
                        (phase, effect) = phase.step(Event::ServerSignal);
                        continue;
                    }
                }
            }
            Effect::ShowFailure => {
                let failure = last.unwrap_or_else(|| {
                    FrontendFailure::new(
                        FailureCode::AutomaticRecoveryDeadline,
                        "The server did not return before the recovery deadline",
                    )
                });
                show_failure(app, lease.identity.clone(), failure, retry).await;
                return;
            }
        }
        if phase == Phase::Recovered {
            reset(&app);
            app.state::<ShellSupervisor>()
                .reconnect
                .manual_retries
                .store(0, Ordering::Release);
            return;
        }
        let event = tokio::select! {
            biased;
            _ = lease.cancelled(crate::crash::exit::subscribe_client_exit()) => return,
            _ = &mut deadline => Event::Deadline,
            result = attempt_result(&mut attempt) => match result {
                Ok(()) => Event::AttemptSucceeded,
                Err(error) => {
                    error.code.record(&error.reason);
                    let class = classify_failure(&error);
                    last = Some(error);
                    Event::AttemptFailed(class)
                }
            },
            Some(()) = next_signal(&mut signals) => Event::ServerSignal,
        };
        if matches!(event, Event::AttemptSucceeded | Event::AttemptFailed(_)) {
            attempt = None;
        }
        if !lease.current() {
            return;
        }
        (phase, effect) = phase.step(event);
    }
}

async fn show_failure(
    app: codeterm_client_shell::app_runtime::AppHandle,
    identity: Arc<()>,
    failure: FrontendFailure,
    retry: Option<u32>,
) {
    let recorded = failure.code.record(&failure.reason);
    let detail = match retry {
        Some(retry) => format!("retry={retry} {recorded}"),
        None => recorded,
    };
    let _ = run_on_main_thread(app, move |handle| {
        let supervisor = handle.state::<ShellSupervisor>();
        if !supervisor.reconnect.owns(&identity) || crate::crash::exit::is_client_exit_pending() {
            return Ok(());
        }
        supervisor.reconnect.incident.lock().waiting = false;
        if let Some(window) = handle
            .get_webview_window("starting")
            .or_else(|| crate::main_view::main_view(&handle))
        {
            surfaces::show_start_failure_recorded(&window, &detail);
        }
        Ok(())
    })
    .await;
}

pub(super) fn root_ready(
    app: &codeterm_client_shell::app_runtime::AppHandle,
    generation: ClientViewGeneration,
) {
    let supervisor = app.state::<ShellSupervisor>();
    let owner = &supervisor.reconnect;
    let incident = owner.incident.lock();
    if incident.accepts_root(generation.navigation) {
        owner.root.send_replace(RootOutcome::Ready);
    }
}

pub(super) fn reset(app: &codeterm_client_shell::app_runtime::AppHandle) {
    *app.state::<ShellSupervisor>().reconnect.incident.lock() = Incident::default();
}

pub(crate) fn cancel(app: &codeterm_client_shell::app_runtime::AppHandle) {
    if let Some(supervisor) = app.try_state::<ShellSupervisor>() {
        supervisor.reconnect.cancel();
        *supervisor.reconnect.incident.lock() = Incident::default();
    }
}

pub(super) async fn cancel_and_wait(
    app: &codeterm_client_shell::app_runtime::AppHandle,
) -> Result<(), String> {
    let pending = app
        .try_state::<ShellSupervisor>()
        .and_then(|supervisor| supervisor.reconnect.cancel_pending());
    let Some(mut completed) = pending else {
        return Ok(());
    };
    tokio::time::timeout(Duration::from_secs(10), async move {
        loop {
            if *completed.borrow_and_update() {
                return Ok(());
            }
            completed
                .changed()
                .await
                .map_err(|_| "Recovery owner completion unavailable".to_string())?;
        }
    })
    .await
    .map_err(|_| "Recovery cancellation exceeded its failure deadline".to_string())?
}

#[cfg(test)]
mod tests;
