//! Pure pressure model: each limit has a separate, easier level to leave it, and CPU must stay high for minutes.

use std::time::Duration;

use serde::Serialize;

const GIB: u64 = 1024 * 1024 * 1024;

const CPU_BUSY_PERCENT: f64 = 90.0;
const CPU_CALM_PERCENT: f64 = 70.0;
const CPU_BUSY_FOR: Duration = Duration::from_secs(180);
const CPU_CALM_FOR: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MachineState {
    #[default]
    Ok,
    LowMemory,
    LowDisk,
    Overloaded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Capacity {
    pub free_bytes: u64,
    pub total_bytes: u64,
}

impl Capacity {
    /// Low below a tenth of the total, capped so a large machine is judged by what work needs.
    fn is_low(self, was_low: bool, cap_bytes: u64) -> bool {
        let enter = (self.total_bytes / 10).min(cap_bytes);
        let limit = if was_low { enter / 2 * 3 } else { enter };
        self.free_bytes < limit
    }
}

/// One sample; `cpu_percent` is the average over `window`, which follows the previous sample directly.
#[derive(Clone, Copy, Debug)]
pub(super) struct Reading {
    pub cpu_percent: Option<f64>,
    pub window: Duration,
    pub memory: Option<Capacity>,
    pub disk: Option<Capacity>,
}

#[derive(Debug, Default)]
pub(super) struct PressureModel {
    low_memory: bool,
    low_disk: bool,
    overloaded: bool,
    cpu_held: Duration,
}

impl PressureModel {
    const MEMORY_CAP: u64 = 3 * GIB;
    const DISK_CAP: u64 = 15 * GIB;

    /// The most urgent state wins: memory stops work at once, a full disk soon, a busy CPU only slows it.
    pub fn observe(&mut self, reading: &Reading) -> MachineState {
        self.low_memory = reading
            .memory
            .is_some_and(|memory| memory.is_low(self.low_memory, Self::MEMORY_CAP));
        self.low_disk = reading
            .disk
            .is_some_and(|disk| disk.is_low(self.low_disk, Self::DISK_CAP));
        self.observe_cpu(reading.cpu_percent, reading.window);
        if self.low_memory {
            MachineState::LowMemory
        } else if self.low_disk {
            MachineState::LowDisk
        } else if self.overloaded {
            MachineState::Overloaded
        } else {
            MachineState::Ok
        }
    }

    /// `cpu_held` counts the unbroken time spent past the level that would change the current verdict.
    fn observe_cpu(&mut self, percent: Option<f64>, window: Duration) {
        let Some(percent) = percent else {
            self.overloaded = false;
            self.cpu_held = Duration::ZERO;
            return;
        };
        let (past, hold_for) = if self.overloaded {
            (percent < CPU_CALM_PERCENT, CPU_CALM_FOR)
        } else {
            (percent >= CPU_BUSY_PERCENT, CPU_BUSY_FOR)
        };
        self.cpu_held = if past {
            self.cpu_held + window
        } else {
            Duration::ZERO
        };
        if self.cpu_held >= hold_for {
            self.overloaded = !self.overloaded;
            self.cpu_held = Duration::ZERO;
        }
    }
}

#[cfg(test)]
mod tests;
