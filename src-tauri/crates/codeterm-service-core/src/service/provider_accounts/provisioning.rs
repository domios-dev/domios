use super::{InvocationContext, ProvisionError, State};
use crate::multiplexer::types::Tab;
use crate::service::messenger::switch_handoff::same_binding;
use crate::service::restore_admission::{changes, priority, Priority};
use crate::service::ServiceContext;
use parking_lot::{Condvar, Mutex};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

type ResultContext = Result<Option<Arc<InvocationContext>>, String>;
enum Provisioned {
    Invocation(Option<Arc<InvocationContext>>),
    Hook(Option<bool>),
    TypedInvocation(Result<Option<Arc<InvocationContext>>, ProvisionError>),
}
type JobResult = Result<Provisioned, String>;
const UNCONFIRMED: &str = "launch_account_supervision_unconfirmed: preparing the account did not finish in time; start the tab again";
const SHUTDOWN: &str = "account_provisioning_refused: service is shutting down";
const SUPERSEDED: &str = "launch_account_source_changed: startup provisioning authority changed";
pub(crate) const RUN_LIMIT: Duration = Duration::from_secs(60);
const QUEUE_LIMIT: Duration = Duration::from_secs(120);
/// Each abandoned job pins one blocking thread until its filesystem call returns.
const ABANDONED_LIMIT: usize = 32;

fn busy(holder: Option<&Owner>) -> String {
    let holder = holder.map_or_else(
        || "earlier launches are still queued".to_owned(),
        |owner| format!("the job started at {} still holds the turn", owner.origin),
    );
    format!("account_provisioning_busy: waited too long to prepare the account, {holder}; start the tab again")
}

thread_local! {
    static OWNED: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    static JOB: std::cell::RefCell<Option<Arc<Owner>>> = const { std::cell::RefCell::new(None) };
    static STARTUP: std::cell::RefCell<Option<(usize, String)>> = const { std::cell::RefCell::new(None) };
}
struct Scope(Option<usize>, Option<Arc<Owner>>);
impl Scope {
    fn enter(state: usize, job: Arc<Owner>) -> Self {
        Self(
            OWNED.with(|owned| owned.replace(Some(state))),
            JOB.with(|current| current.replace(Some(job))),
        )
    }
}
impl Drop for Scope {
    fn drop(&mut self) {
        OWNED.with(|owned| owned.set(self.0));
        JOB.with(|current| current.replace(self.1.take()));
    }
}

fn owns(svc: &ServiceContext) -> bool {
    let state = identity(svc);
    OWNED.with(|owned| owned.get() == Some(state))
}

fn identity(svc: &ServiceContext) -> usize {
    svc.ext_or_init::<State>(State::default) as *const State as usize
}

#[must_use]
pub(crate) struct StartupScope(
    Option<(usize, String)>,
    std::marker::PhantomData<std::rc::Rc<()>>,
);

impl StartupScope {
    pub(crate) fn enter(svc: &ServiceContext, tab: &str) -> Self {
        Self(
            STARTUP.with(|scope| scope.replace(Some((identity(svc), tab.to_owned())))),
            std::marker::PhantomData,
        )
    }
}

impl Drop for StartupScope {
    fn drop(&mut self) {
        STARTUP.with(|scope| scope.replace(self.0.take()));
    }
}

fn startup_tab(svc: &ServiceContext) -> Option<String> {
    STARTUP.with(|scope| {
        scope
            .borrow()
            .as_ref()
            .filter(|(state, _)| *state == identity(svc))
            .map(|(_, tab)| tab.clone())
    })
}

pub(crate) fn in_startup(svc: &ServiceContext, tab: &str) -> bool {
    startup_tab(svc).as_deref() == Some(tab)
}

pub(crate) fn startup_tab_is_current(svc: &ServiceContext, expected: &Tab) -> bool {
    svc.mux
        .read()
        .get_tab(&expected.id)
        .is_some_and(|current| matches_startup_tab(expected, current))
}

fn matches_startup_tab(expected: &Tab, current: &Tab) -> bool {
    same_binding(expected, current)
        && current.restored_from_snapshot == expected.restored_from_snapshot
        && !current.frozen
        && current.boot_stage != Some(crate::service::boot_stage::BootStage::SpawnFailed)
        && !current
            .close_restore
            .as_ref()
            .is_some_and(|closed| closed.stopped)
}

fn validate_startup_tab(svc: &ServiceContext, expected: &Tab) -> Result<(), String> {
    if startup_tab_is_current(svc, expected) {
        Ok(())
    } else {
        Err(SUPERSEDED.into())
    }
}

pub(super) struct Waiter {
    tab: Option<String>,
}

impl Waiter {
    fn priority(&self, mux: &crate::multiplexer::state::MultiplexerState) -> Priority {
        self.tab
            .as_deref()
            .map_or(Priority::Visible, |tab| priority(mux, tab))
    }
}

struct Queued<'a> {
    state: &'a State,
    waiter: Arc<Waiter>,
}

impl<'a> Queued<'a> {
    fn join(svc: &'a ServiceContext, expected: Option<&Tab>) -> Self {
        let state = svc.ext_or_init::<State>(State::default);
        let waiter = Arc::new(Waiter {
            tab: expected.map(|tab| tab.id.clone()),
        });
        state.provisioning_waiters.lock().push(waiter.clone());
        changes().notify();
        Self { state, waiter }
    }
}

impl Drop for Queued<'_> {
    fn drop(&mut self) {
        self.state
            .provisioning_waiters
            .lock()
            .retain(|waiter| !Arc::ptr_eq(waiter, &self.waiter));
        changes().notify();
    }
}

/// Blocks the job's own thread, so an async caller never waits for the turn.
fn acquire_turn(
    svc: &ServiceContext,
    queued: &Queued<'_>,
    expected: Option<&Tab>,
    owner: &Arc<Owner>,
    deadline: Instant,
) -> Result<(), String> {
    let state = queued.state;
    loop {
        let observed = changes().revision();
        if crate::crash::shutdown::is_shutting_down() {
            return Err(SHUTDOWN.into());
        }
        if owner.cancelled.load(Ordering::Acquire) {
            return Err(UNCONFIRMED.into());
        }
        {
            let mux = svc.mux.read();
            if expected.is_some_and(|expected| {
                !mux.get_tab(&expected.id)
                    .is_some_and(|current| matches_startup_tab(expected, current))
            }) {
                return Err(SUPERSEDED.into());
            }
            let waiting = state.provisioning_waiters.lock();
            let mut slot = state.provisioning_job.lock();
            if slot.is_none() {
                let next = waiting.iter().min_by_key(|waiter| waiter.priority(&mux));
                if next.is_some_and(|next| Arc::ptr_eq(next, &queued.waiter)) {
                    return crate::crash::shutdown::with_shutdown_admission(|| {
                        *slot = Some(owner.clone());
                    })
                    .ok_or_else(|| SHUTDOWN.into());
                }
            }
            if Instant::now() >= deadline {
                return Err(busy(slot.as_deref()));
            }
        }
        changes().wait_until(observed, deadline);
    }
}

pub(super) struct Owner {
    origin: &'static std::panic::Location<'static>,
    granted: Mutex<Option<Instant>>,
    cancelled: AtomicBool,
    finished: AtomicBool,
    result: Mutex<Option<JobResult>>,
    changed: Condvar,
    notified: tokio::sync::Notify,
    handle: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

pub(crate) struct Observation {
    service: ServiceContext,
    owner: Arc<Owner>,
    refused: AtomicBool,
    queue_limit: Duration,
}

/// Returns whether this job held the turn, so only its first caller counts it.
fn release_turn(svc: &ServiceContext, owner: &Arc<Owner>) -> bool {
    let mut slot = svc
        .ext_or_init::<State>(State::default)
        .provisioning_job
        .lock();
    let held = slot
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, owner));
    if held {
        *slot = None;
    }
    drop(slot);
    changes().notify();
    held
}

struct Retained {
    service: ServiceContext,
    owner: Arc<Owner>,
    _receipt: super::work::Receipt,
}

impl Drop for Retained {
    fn drop(&mut self) {
        let granted = self.owner.granted.lock().is_some();
        if !release_turn(&self.service, &self.owner) && granted {
            self.service
                .ext_or_init::<State>(State::default)
                .abandoned_provisioning
                .fetch_sub(1, Ordering::AcqRel);
        }
    }
}

/// Refuses when the job running on this thread was already abandoned.
pub(super) fn require_current() -> Result<(), String> {
    let abandoned = JOB.with(|job| {
        job.borrow()
            .as_ref()
            .is_some_and(|job| job.cancelled.load(Ordering::Acquire))
    });
    if abandoned {
        return Err(UNCONFIRMED.into());
    }
    Ok(())
}

pub(crate) fn require_running() -> Result<(), String> {
    if crate::crash::shutdown::is_shutting_down() {
        return Err(SHUTDOWN.into());
    }
    Ok(())
}

#[track_caller]
pub(crate) fn start(
    svc: &ServiceContext,
    provision: impl FnOnce() -> ResultContext + Send + 'static,
) -> Result<Observation, String> {
    start_job(svc, move || provision().map(Provisioned::Invocation))
}

#[track_caller]
pub(super) fn invocation(
    svc: &ServiceContext,
    provision: impl FnOnce() -> ResultContext + Send + 'static,
) -> ResultContext {
    if owns(svc) {
        return provision();
    }
    start(svc, provision)?.wait_blocking(RUN_LIMIT)
}

#[track_caller]
pub(super) fn typed_invocation(
    svc: &ServiceContext,
    provision: impl FnOnce() -> Result<Option<Arc<InvocationContext>>, ProvisionError> + Send + 'static,
) -> Result<Option<Arc<InvocationContext>>, ProvisionError> {
    if owns(svc) {
        return provision();
    }
    let observation = start_job(svc, move || Ok(Provisioned::TypedInvocation(provision())))?;
    match observation.wait_raw_blocking(RUN_LIMIT)? {
        Provisioned::TypedInvocation(result) => result,
        _ => Err("account_provisioning_refused: unexpected job result".into()),
    }
}

#[track_caller]
pub(super) fn hook(
    svc: &ServiceContext,
    prepare: impl FnOnce() -> Result<Option<bool>, String> + Send + 'static,
) -> Result<Option<bool>, String> {
    if owns(svc) {
        return prepare();
    }
    match start_job(svc, move || prepare().map(Provisioned::Hook))?.wait_raw_blocking(RUN_LIMIT)? {
        Provisioned::Hook(available) => Ok(available),
        _ => Err("account_provisioning_refused: unexpected job result".into()),
    }
}

#[track_caller]
fn start_job(
    svc: &ServiceContext,
    provision: impl FnOnce() -> JobResult + Send + 'static,
) -> Result<Observation, String> {
    require_running()?;
    let state = svc.ext_or_init::<State>(State::default);
    if state.abandoned_provisioning.load(Ordering::Acquire) >= ABANDONED_LIMIT {
        return Err("account_provisioning_refused: the disk holding the saved sign-ins is not responding; check it, then restart Domios".into());
    }
    let expected = startup_tab(svc)
        .map(|tab| svc.mux.read().get_tab(&tab).cloned().ok_or(SUPERSEDED))
        .transpose()?;
    let owner = Arc::new(Owner {
        origin: std::panic::Location::caller(),
        granted: Mutex::new(None),
        cancelled: AtomicBool::new(false),
        finished: AtomicBool::new(false),
        result: Mutex::new(None),
        changed: Condvar::new(),
        notified: tokio::sync::Notify::new(),
        handle: Mutex::new(None),
    });
    let queue_limit = queue_limit(svc);
    let deadline = Instant::now() + queue_limit;
    if let Some(expected) = &expected {
        crate::startup::boot_timing::mark(&expected.id, None, "startup_provisioning_queued");
    }
    let retained = Retained {
        service: svc.clone(),
        owner: owner.clone(),
        _receipt: super::work::Receipt::capture(svc),
    };
    let job = owner.clone();
    let identity = identity(svc);
    let service = svc.clone();
    let handle = svc.rt.spawn_blocking(move || {
        let _scope = Scope::enter(identity, job.clone());
        let result = {
            // Joining here keeps a job without a thread from holding up the queue.
            let queued = Queued::join(&service, expected.as_ref());
            acquire_turn(&service, &queued, expected.as_ref(), &job, deadline)
        }
        .and_then(|()| {
            if let Some(expected) = &expected {
                crate::startup::boot_timing::mark(
                    &expected.id,
                    None,
                    "startup_provisioning_granted",
                );
            }
            {
                let _result = job.result.lock();
                *job.granted.lock() = Some(Instant::now());
                job.changed.notify_all();
                job.notified.notify_waiters();
            }
            // An observer that left before the grant was recorded could not release it.
            if job.cancelled.load(Ordering::Acquire) {
                return Err(UNCONFIRMED.into());
            }
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if let Some(expected) = &expected {
                    validate_startup_tab(&service, expected)?;
                }
                provision()
            }))
            .unwrap_or_else(|_| {
                Err("account_provisioning_refused: retained job exited unexpectedly".into())
            })
        });
        let result = if job.cancelled.load(Ordering::Acquire)
            || crate::crash::shutdown::is_shutting_down()
        {
            Err(UNCONFIRMED.into())
        } else {
            result
        };
        drop(retained);
        let mut stored = job.result.lock();
        *stored = Some(result);
        job.finished.store(true, Ordering::Release);
        job.changed.notify_all();
        job.notified.notify_waiters();
        drop(stored);
    });
    *owner.handle.lock() = Some(handle);
    Ok(Observation {
        service: svc.clone(),
        owner,
        refused: AtomicBool::new(false),
        queue_limit,
    })
}

impl Observation {
    pub(crate) fn observed_completed_refusal(&self) -> bool {
        let _result = self.owner.result.lock();
        self.refused.load(Ordering::Relaxed)
            && self.owner.finished.load(Ordering::Acquire)
            && !self.owner.cancelled.load(Ordering::Acquire)
    }

    fn take_settled(&self, result: &mut Option<JobResult>) -> Option<JobResult> {
        if self.owner.cancelled.load(Ordering::Acquire) {
            return Some(Err(UNCONFIRMED.into()));
        }
        if !self.owner.finished.load(Ordering::Acquire) {
            return None;
        }
        let value = result.take()?;
        // A job without a turn, or one that met a busy home, refused nothing about the account.
        let refused = self.owner.granted.lock().is_some()
            && value
                .as_ref()
                .err()
                .is_some_and(|reason| !reason.starts_with("account_provisioning_busy:"));
        self.refused.store(refused, Ordering::Relaxed);
        Some(value)
    }

    /// Ends the observation and gives the turn back, even while the job is stuck.
    fn abandon(&self) {
        let running = {
            let _result = self.owner.result.lock();
            self.owner.cancelled.store(true, Ordering::Release);
            !self.owner.finished.load(Ordering::Acquire)
        };
        if !running {
            return;
        }
        let abandoned = &self
            .service
            .ext_or_init::<State>(State::default)
            .abandoned_provisioning;
        abandoned.fetch_add(1, Ordering::AcqRel);
        if self.owner.granted.lock().is_some() && release_turn(&self.service, &self.owner) {
            log::warn!(
                "[provider-accounts] provisioning started at {} was abandoned while running",
                self.owner.origin
            );
        } else {
            abandoned.fetch_sub(1, Ordering::AcqRel);
            changes().notify();
        }
    }

    pub(crate) fn wait_blocking(&self, timeout: Duration) -> ResultContext {
        match self.wait_raw_blocking(timeout)? {
            Provisioned::Invocation(invocation) => Ok(invocation),
            _ => Err("account_provisioning_refused: unexpected job result".into()),
        }
    }

    fn wait_raw_blocking(&self, timeout: Duration) -> JobResult {
        let queue_deadline = Instant::now() + self.queue_limit + timeout;
        let mut result = self.owner.result.lock();
        loop {
            if let Some(result) = self.take_settled(&mut result) {
                return result;
            }
            let deadline = self
                .owner
                .granted
                .lock()
                .map_or(queue_deadline, |granted| granted + timeout);
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                drop(result);
                self.abandon();
                return Err(UNCONFIRMED.into());
            }
            self.owner.changed.wait_for(&mut result, remaining);
        }
    }

    /// Settles with `Some`, or returns `None` once the job has its turn.
    async fn progress(&self, until_granted: bool) -> Option<JobResult> {
        loop {
            let changed = self.owner.notified.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut result = self.owner.result.lock();
                if let Some(result) = self.take_settled(&mut result) {
                    return Some(result);
                }
                if until_granted && self.owner.granted.lock().is_some() {
                    return None;
                }
            }
            changed.await;
        }
    }

    pub(crate) async fn wait(&self, timeout: Duration) -> ResultContext {
        let queued = tokio::time::timeout(self.queue_limit + timeout, self.progress(true)).await;
        let settled = match queued {
            Ok(Some(result)) => Some(result),
            Ok(None) => tokio::time::timeout(timeout, self.progress(false))
                .await
                .unwrap_or_default(),
            Err(_) => None,
        };
        let Some(result) = settled else {
            self.abandon();
            return Err(UNCONFIRMED.into());
        };
        match result? {
            Provisioned::Invocation(invocation) => Ok(invocation),
            _ => Err("account_provisioning_refused: unexpected job result".into()),
        }
    }
}

impl Drop for Observation {
    fn drop(&mut self) {
        self.abandon();
    }
}

#[cfg(not(test))]
fn queue_limit(_: &ServiceContext) -> Duration {
    QUEUE_LIMIT
}

#[cfg(test)]
pub(crate) struct QueueLimit(pub Duration);

#[cfg(test)]
fn queue_limit(svc: &ServiceContext) -> Duration {
    svc.try_ext::<QueueLimit>()
        .map_or(QUEUE_LIMIT, |limit| limit.0)
}

#[cfg(test)]
pub(crate) fn retained_count(svc: &ServiceContext) -> usize {
    usize::from(
        svc.ext_or_init::<State>(State::default)
            .provisioning_job
            .lock()
            .is_some(),
    )
}

#[cfg(test)]
pub(crate) fn wait_for_waiters(svc: &ServiceContext, count: usize, deadline: Instant) {
    let state = svc.ext_or_init::<State>(State::default);
    loop {
        let observed = changes().revision();
        if state.provisioning_waiters.lock().len() == count {
            return;
        }
        assert!(
            changes().wait_until(observed, deadline),
            "provisioning waiters did not register"
        );
    }
}

#[cfg(test)]
mod tests;
