#[derive(Clone, Debug)]
pub struct Sample {
    pub stage: &'static str,
    pub used: usize,
    pub remaining: usize,
    pub capacity: usize,
    pub thread: std::thread::ThreadId,
}

#[cfg(all(windows, any(debug_assertions, test, feature = "test-support")))]
#[inline(never)]
fn sample(stage: &'static str) -> Option<Sample> {
    let (mut low, mut high) = (0, 0);
    unsafe {
        windows_sys::Win32::System::Threading::GetCurrentThreadStackLimits(&mut low, &mut high);
    }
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
    #[cfg(all(windows, any(debug_assertions, test, feature = "test-support")))]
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
