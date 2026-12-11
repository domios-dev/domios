use std::future::Future;

pub struct SingleFlight<T> {
    gate: tokio::sync::Mutex<()>,
    completed: parking_lot::Mutex<Completed<T>>,
}

struct Completed<T> {
    generation: u64,
    explicit: bool,
    result: Option<Result<T, String>>,
}

impl<T: Clone> SingleFlight<T> {
    pub const fn new() -> Self {
        Self {
            gate: tokio::sync::Mutex::const_new(()),
            completed: parking_lot::Mutex::new(Completed {
                generation: 0,
                explicit: false,
                result: None,
            }),
        }
    }

    pub fn generation(&self) -> u64 {
        self.completed.lock().generation
    }

    /// An explicit caller never shares an automatic result, which may come from the throttled cache.
    pub async fn run<F, Fut>(
        &self,
        generation: u64,
        explicit: bool,
        refresh: F,
    ) -> Result<T, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let _guard = self.gate.lock().await;
        {
            let completed = self.completed.lock();
            if completed.generation != generation && (completed.explicit || !explicit) {
                if let Some(result) = &completed.result {
                    return result.clone();
                }
            }
        }
        let result = refresh().await;
        let mut completed = self.completed.lock();
        completed.generation = completed.generation.wrapping_add(1);
        completed.explicit = explicit;
        completed.result = Some(result.clone());
        result
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn fresh(checked_at_ms: Option<u64>, now_ms: u64) -> bool {
    checked_at_ms
        .and_then(|checked| now_ms.checked_sub(checked))
        .is_some_and(|age| {
            age < codeterm_update::discovery_policy::EVENT_THROTTLE.as_millis() as u64
        })
}

#[cfg(test)]
mod tests;
