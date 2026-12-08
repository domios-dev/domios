use std::sync::Arc;
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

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

/// One per page session: captures and metrics changes run alone; input never overlaps them.
#[derive(Clone, Default)]
pub(crate) struct EmulationGate(Arc<RwLock<()>>);

pub(crate) struct GateGuard<'a> {
    _shared: Option<RwLockReadGuard<'a, ()>>,
    _exclusive: Option<RwLockWriteGuard<'a, ()>>,
}

impl EmulationGate {
    pub(crate) async fn enter(&self, access: Option<GateAccess>) -> GateGuard<'_> {
        match access {
            None => GateGuard {
                _shared: None,
                _exclusive: None,
            },
            Some(GateAccess::Shared) => GateGuard {
                _shared: Some(self.0.read().await),
                _exclusive: None,
            },
            Some(GateAccess::Exclusive) => GateGuard {
                _shared: None,
                _exclusive: Some(self.0.write().await),
            },
        }
    }
}

#[cfg(test)]
mod tests;
