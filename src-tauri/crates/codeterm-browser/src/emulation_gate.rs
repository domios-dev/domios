use std::sync::Arc;
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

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
