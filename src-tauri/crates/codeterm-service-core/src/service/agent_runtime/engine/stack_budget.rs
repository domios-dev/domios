#[derive(Clone, Debug)]
pub struct Sample {
    pub stage: &'static str,
    pub used: usize,
    pub remaining: usize,
    pub capacity: usize,
    pub thread: std::thread::ThreadId,
}

#[cfg(all(windows, any(debug_assertions, test, feature = "test-support")))]
fn limits() -> Option<(usize, usize)> {
    let (mut low, mut high) = (0, 0);
    unsafe {
        windows_sys::Win32::System::Threading::GetCurrentThreadStackLimits(&mut low, &mut high);
    }
    Some((low, high))
}

#[cfg(all(
    target_os = "linux",
    any(debug_assertions, test, feature = "test-support")
))]
fn limits() -> Option<(usize, usize)> {
    unsafe {
        let mut attributes = std::mem::MaybeUninit::uninit();
        if libc::pthread_getattr_np(libc::pthread_self(), attributes.as_mut_ptr()) != 0 {
            return None;
        }
        let mut attributes = attributes.assume_init();
        let (mut base, mut size) = (std::ptr::null_mut(), 0);
        let result = libc::pthread_attr_getstack(&attributes, &mut base, &mut size);
        libc::pthread_attr_destroy(&mut attributes);
        if result != 0 {
            return None;
        }
        let low = base as usize;
        Some((low, low.checked_add(size)?))
    }
}

#[cfg(all(
    any(windows, target_os = "linux"),
    any(debug_assertions, test, feature = "test-support")
))]
#[inline(never)]
fn sample(stage: &'static str) -> Option<Sample> {
    let (low, high) = limits()?;
    let marker = 0u8;
    let cursor = std::hint::black_box(&marker) as *const u8 as usize;
    (low < cursor && cursor < high).then(|| Sample {
        stage,
        used: high - cursor,
        remaining: cursor - low,
        capacity: high - low,
        thread: std::thread::current().id(),
    })
}

pub fn record(_tab: &str, _stage: &'static str) {
    #[cfg(all(
        any(windows, target_os = "linux"),
        any(debug_assertions, test, feature = "test-support")
    ))]
    if let Some(sample) = sample(_stage) {
        log::debug!(
            "[runtime-stack] tab={_tab} stage={} used={} remaining={} capacity={}",
            sample.stage,
            sample.used,
            sample.remaining,
            sample.capacity
        );
        #[cfg(any(test, feature = "test-support"))]
        if let Some(samples) = OBSERVERS.lock().get(_tab).cloned() {
            eprintln!("runtime stack: {sample:?}");
            samples.lock().push(sample);
        }
    }
}

#[cfg(any(test, feature = "test-support"))]
use parking_lot::Mutex;
#[cfg(any(test, feature = "test-support"))]
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

#[cfg(any(test, feature = "test-support"))]
static OBSERVERS: LazyLock<Mutex<HashMap<String, Arc<Mutex<Vec<Sample>>>>>> =
    LazyLock::new(Mutex::default);

#[cfg(any(test, feature = "test-support"))]
pub struct Observation {
    tab: String,
    samples: Arc<Mutex<Vec<Sample>>>,
}

#[cfg(any(test, feature = "test-support"))]
impl Observation {
    pub fn install(tab: &str) -> Self {
        let samples = Arc::new(Mutex::new(Vec::new()));
        assert!(OBSERVERS
            .lock()
            .insert(tab.to_owned(), samples.clone())
            .is_none());
        Self {
            tab: tab.to_owned(),
            samples,
        }
    }

    pub fn samples(&self) -> Vec<Sample> {
        self.samples.lock().clone()
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Drop for Observation {
    fn drop(&mut self) {
        OBSERVERS.lock().remove(&self.tab);
    }
}
