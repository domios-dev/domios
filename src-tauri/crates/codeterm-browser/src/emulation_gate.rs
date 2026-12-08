use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

const QUEUED: u8 = 0;
const ON_WIRE: u8 = 1;
const WITHDRAWN: u8 = 2;

/// Where a held message is. Only one Chrome has actually received can wedge its emulation.
#[derive(Default)]
pub(crate) struct Wire(AtomicU8);

impl Wire {
    /// The writer's claim just before writing; false means the sender withdrew it first.
    pub(crate) fn claim_for_write(&self) -> bool {
        self.transition(ON_WIRE)
    }

    /// An abandoning sender's claim; false means Chrome may already have the message.
    pub(crate) fn withdraw(&self) -> bool {
        self.transition(WITHDRAWN)
    }

    pub(crate) fn on_wire(&self) -> bool {
        self.0.load(Ordering::Acquire) == ON_WIRE
    }

    fn transition(&self, to: u8) -> bool {
        self.0
            .compare_exchange(QUEUED, to, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
}

/// What the abandonment bound does with a held command Chrome still has not answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Watchdog {
    /// Never written: Chrome never saw it, so drop it from the queue and release.
    Withdraw,
    /// A JS dialog blocks rendering; the capture is waiting, not wedged.
    AwaitDialog,
    Detach,
}

pub(crate) fn watchdog_verdict(on_wire: bool, dialog_open: bool) -> Watchdog {
    match (on_wire, dialog_open) {
        (false, _) => Watchdog::Withdraw,
        (true, true) => Watchdog::AwaitDialog,
        (true, false) => Watchdog::Detach,
    }
}

/// How one CDP command touches the page's device emulation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum GateAccess {
    /// Input is mapped through the emulation that is live when Chrome receives it.
    Shared,
    /// Chrome swaps emulation for a capture and later restores what it saw at the start, so an
    /// overlapping capture or metrics change leaves the swapped scale behind for every later input.
    Exclusive,
}

pub(crate) fn gate_access(method: &str) -> Option<GateAccess> {
    match method {
        "Page.captureScreenshot"
        | "Emulation.setDeviceMetricsOverride"
        | "Emulation.clearDeviceMetricsOverride" => Some(GateAccess::Exclusive),
        input if input.starts_with("Input.") => Some(GateAccess::Shared),
        _ => None,
    }
}

pub(crate) fn batch_access<'a>(methods: impl IntoIterator<Item = &'a str>) -> Option<GateAccess> {
    methods.into_iter().filter_map(gate_access).max()
}

/// Exclusive emulation access. It travels with the pending reply, so it is released only when
/// Chrome answers, the session detaches or the connection closes, never when a caller gives up.
pub struct EmulationHold {
    _guard: OwnedRwLockWriteGuard<()>,
}

/// One per page session: captures and metrics changes run alone; input never overlaps them.
#[derive(Clone, Default)]
pub(crate) struct EmulationGate(Arc<RwLock<()>>);

impl EmulationGate {
    pub(crate) async fn shared(&self) -> OwnedRwLockReadGuard<()> {
        self.0.clone().read_owned().await
    }

    pub(crate) async fn exclusive(&self) -> EmulationHold {
        EmulationHold {
            _guard: self.0.clone().write_owned().await,
        }
    }

    #[cfg(test)]
    pub(crate) fn is_free(&self) -> bool {
        self.0.try_write().is_ok()
    }
}

#[cfg(test)]
mod tests;
