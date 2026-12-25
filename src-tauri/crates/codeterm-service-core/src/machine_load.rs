//! Load of the machine this daemon runs on: CPU, memory and the disk that holds the Domios data directory.
//! Nothing samples in the background; callers trigger a blocking read and share a briefly cached answer.

mod pressure;

use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;

pub use pressure::MachineState;
use pressure::{Capacity, PressureModel, Reading};

const CACHE_FOR: Duration = Duration::from_secs(5);
/// CPU time is averaged since the previous read; past this gap the average no longer describes the present.
const MAX_CPU_WINDOW: Duration = Duration::from_secs(90);
const FIRST_CPU_WINDOW: Duration = Duration::from_secs(1);

/// Numbers only: this answer crosses the mesh, so it never names a process or a path.
/// A value the platform could not measure is null.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct MachineLoad {
    pub state: MachineState,
    pub cpu_percent: Option<f64>,
    pub cpu_window_ms: u64,
    pub cpus: usize,
    pub memory_available_bytes: Option<u64>,
    pub memory_total_bytes: Option<u64>,
    pub disk_free_bytes: Option<u64>,
    pub disk_total_bytes: Option<u64>,
}

impl MachineLoad {
    fn new(state: MachineState, cpus: usize, reading: &Reading) -> Self {
        Self {
            state,
            cpu_percent: reading
                .cpu_percent
                .map(|percent| (percent * 10.0).round() / 10.0),
            cpu_window_ms: reading.window.as_millis() as u64,
            cpus,
            memory_available_bytes: reading.memory.map(|memory| memory.free_bytes),
            memory_total_bytes: reading.memory.map(|memory| memory.total_bytes),
            disk_free_bytes: reading.disk.map(|disk| disk.free_bytes),
            disk_total_bytes: reading.disk.map(|disk| disk.total_bytes),
        }
    }
}

struct Sampler {
    system: Option<sysinfo::System>,
    pressure: PressureModel,
    last: Option<(Instant, MachineLoad)>,
}

/// Blocking: an unwatched machine needs one CPU window measured first. Call it off the async runtime.
pub fn read() -> MachineLoad {
    static SAMPLER: OnceLock<Mutex<Sampler>> = OnceLock::new();
    SAMPLER
        .get_or_init(|| {
            Mutex::new(Sampler {
                system: sysinfo::System::new().ok(),
                pressure: PressureModel::default(),
                last: None,
            })
        })
        .lock()
        .read()
}

impl Sampler {
    fn read(&mut self) -> MachineLoad {
        let since_last = match &self.last {
            Some((at, load)) if at.elapsed() < CACHE_FOR => return load.clone(),
            Some((at, _)) => Some(at.elapsed()).filter(|window| *window <= MAX_CPU_WINDOW),
            None => None,
        };
        if self.system.is_none() {
            self.system = sysinfo::System::new().ok();
        }
        let (cpus, reading) = if let Some(system) = self.system.as_mut() {
            let window = match since_last {
                Some(window) => window,
                None => {
                    self.pressure = PressureModel::default();
                    system.refresh_cpu_usage();
                    let started = Instant::now();
                    // The measurement itself: CPU usage is the difference between two counter reads.
                    std::thread::sleep(FIRST_CPU_WINDOW);
                    started.elapsed()
                }
            };
            system.refresh_cpu_usage();
            system.refresh_memory();
            let cpus = system.cpus().len();
            let cpu_percent = f64::from(system.global_cpu_usage());
            (
                cpus,
                Reading {
                    cpu_percent: (cpus > 0 && cpu_percent.is_finite())
                        .then(|| cpu_percent.clamp(0.0, 100.0)),
                    window,
                    memory: measured_memory(system.available_memory(), system.total_memory()),
                    disk: disk_capacity(&codeterm_paths::data_dir_path()),
                },
            )
        } else {
            (
                0,
                Reading {
                    cpu_percent: None,
                    window: Duration::ZERO,
                    memory: None,
                    disk: disk_capacity(&codeterm_paths::data_dir_path()),
                },
            )
        };
        let load = MachineLoad::new(self.pressure.observe(&reading), cpus, &reading);
        self.last = Some((Instant::now(), load.clone()));
        load
    }
}

/// sysinfo reports a failed memory query as zero, which must not read as an exhausted machine.
fn measured_memory(free_bytes: u64, total_bytes: u64) -> Option<Capacity> {
    (free_bytes > 0 && total_bytes > 0).then_some(Capacity {
        free_bytes,
        total_bytes,
    })
}

/// Free space on the volume holding `path`, in whole GiB.
pub(crate) fn free_disk_gb(path: &str) -> Option<u64> {
    disk_capacity(Path::new(path)).map(|disk| disk.free_bytes >> 30)
}

#[cfg(unix)]
fn disk_capacity(path: &Path) -> Option<Capacity> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    let block = stat.f_frsize as u64;
    Some(Capacity {
        free_bytes: (stat.f_bavail as u64).saturating_mul(block),
        total_bytes: (stat.f_blocks as u64).saturating_mul(block),
    })
}

#[cfg(windows)]
fn disk_capacity(path: &Path) -> Option<Capacity> {
    use std::os::windows::ffi::OsStrExt;
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let (mut free_bytes, mut total_bytes) = (0, 0);
    let answered = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut free_bytes,
            &mut total_bytes,
            std::ptr::null_mut(),
        )
    };
    (answered != 0).then_some(Capacity {
        free_bytes,
        total_bytes,
    })
}

#[cfg(test)]
mod tests;
