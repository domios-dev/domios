use crate::service::ServiceContext;
use std::{cell::Cell, sync::Arc};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const READERS: usize = 4;
const QUANTUM: u64 = codeterm_plugin::jsonl_window::SCAN_BUF_BYTES as u64;
const RAW_UNITS: usize = codeterm_plugin::jsonl_window::MAX_RECORD_BYTES.div_ceil(QUANTUM) as usize;
const BUSY: &str = r#"{"code":"request_busy","resource":"host_transcript","retryable":true,"message":"Chat history is busy; retry this read."}"#;

thread_local! {
    static ACTIVE: Cell<usize> = const { Cell::new(0) };
}

pub(crate) struct Admission {
    readers: Arc<Semaphore>,
    projections: Arc<Semaphore>,
    raw: Arc<Semaphore>,
}

impl Default for Admission {
    fn default() -> Self {
        Self {
            readers: Arc::new(Semaphore::new(READERS)),
            projections: Arc::new(Semaphore::new(READERS)),
            raw: Arc::new(Semaphore::new(RAW_UNITS)),
        }
    }
}

#[derive(Default)]
struct Shared(Arc<Admission>);

pub(crate) fn for_service(svc: &ServiceContext) -> Arc<Admission> {
    svc.ext_or_init(Shared::default).0.clone()
}

pub fn is_busy_error(error: &str) -> bool {
    error == BUSY
}

pub struct ReadPermit {
    admission: Arc<Admission>,
    _permit: OwnedSemaphorePermit,
}

struct Scope(usize);
impl Drop for Scope {
    fn drop(&mut self) {
        ACTIVE.with(|active| active.set(self.0));
    }
}

impl ReadPermit {
    pub fn run<T>(self, read: impl FnOnce() -> T) -> T {
        let key = Arc::as_ptr(&self.admission) as usize;
        let _permit = self;
        let _scope = Scope(ACTIVE.with(|active| active.replace(key)));
        read()
    }
}

impl Admission {
    fn try_read(self: &Arc<Self>) -> Result<ReadPermit, String> {
        let permit = self
            .readers
            .clone()
            .try_acquire_owned()
            .map_err(|_| BUSY.to_owned())?;
        Ok(ReadPermit {
            admission: self.clone(),
            _permit: permit,
        })
    }

    pub(crate) fn try_projection(self: &Arc<Self>, bytes: u64) -> Result<ProjectionPermit, String> {
        let slot = self
            .projections
            .clone()
            .try_acquire_owned()
            .map_err(|_| BUSY.to_owned())?;
        let mut permit = ProjectionPermit {
            admission: self.clone(),
            _slot: slot,
            raw: None,
            units: 0,
        };
        permit.reserve(bytes)?;
        Ok(permit)
    }
}

pub fn try_admit_read(svc: &ServiceContext) -> Result<ReadPermit, String> {
    for_service(svc).try_read()
}

pub(super) fn with_read<T>(
    svc: &ServiceContext,
    read: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let admission = for_service(svc);
    if ACTIVE.with(|active| active.get() == Arc::as_ptr(&admission) as usize) {
        read()
    } else {
        admission.try_read()?.run(read)
    }
}

pub(crate) struct ProjectionPermit {
    admission: Arc<Admission>,
    _slot: OwnedSemaphorePermit,
    raw: Option<OwnedSemaphorePermit>,
    units: u32,
}

impl ProjectionPermit {
    pub(crate) fn reserve(&mut self, bytes: u64) -> Result<(), String> {
        let units = u32::try_from(bytes.div_ceil(QUANTUM).max(1)).map_err(|_| BUSY.to_owned())?;
        if units == self.units {
            return Ok(());
        }
        // The scan buffer has been released before its reservation becomes a whole-record reservation.
        self.raw = None;
        self.units = 0;
        self.raw = Some(
            self.admission
                .raw
                .clone()
                .try_acquire_many_owned(units)
                .map_err(|_| BUSY.to_owned())?,
        );
        self.units = units;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
