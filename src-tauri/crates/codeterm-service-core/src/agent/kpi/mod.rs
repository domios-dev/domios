//! KPI choke-point instrumentation. Observation only: nothing here may alter delivery,
//! lifecycle, report or nudge behaviour, and every writer is gated on `kpi.enabled`.

pub mod attribution;
pub(crate) mod background;
mod bindings;
mod quota_stamp;
mod rebuild;
pub mod recorder;
pub mod usage;

pub use attribution::{deliver_event_kind, KpiAttribution};
pub use recorder::{KpiRecorder, REASON_NO_INPUT_ANCHOR};
pub use usage::UsageSource;

#[cfg(test)]
mod dedupe_tests;
#[cfg(test)]
pub(crate) mod scratch_dir;
#[cfg(test)]
mod tests;
