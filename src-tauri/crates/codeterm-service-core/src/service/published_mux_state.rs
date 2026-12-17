use arc_swap::ArcSwap;
use bytes::Bytes;
use serde::Serialize;
use std::sync::{Arc, OnceLock};

mod status_delta;

#[cfg(test)]
thread_local! {
    static JSON_ENCODINGS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static EQUAL_EXCEPT_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn snapshots_equal(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    #[cfg(test)]
    EQUAL_EXCEPT_CALLS.with(|count| count.set(count.get() + 1));
    status_delta::equal_except(a, b, &["generation"])
}

fn encode(value: &serde_json::Value) -> Result<Bytes, serde_json::Error> {
    #[cfg(test)]
    JSON_ENCODINGS.with(|count| count.set(count.get() + 1));
    serde_json::to_vec(value).map(Bytes::from)
}

struct Snapshot {
    generation: u64,
    /// Newest generation offered, which may carry content identical to `json`.
    latest: u64,
    /// Encoded once, on first need: clients apply status frames as deltas, so a
    /// working ticker's per-second values are usually never read whole.
    json: Arc<OnceLock<Bytes>>,
    value: Arc<serde_json::Value>,
}

impl Snapshot {
    fn new(generation: u64, value: &impl Serialize) -> Result<Self, serde_json::Error> {
        Ok(Self::of(generation, Arc::new(serde_json::to_value(value)?)))
    }

    fn of(generation: u64, value: Arc<serde_json::Value>) -> Self {
        Self {
            generation,
            latest: generation,
            json: Arc::default(),
            value,
        }
    }

    fn json(&self) -> Bytes {
        self.json
            .get_or_init(|| {
                encode(&self.value).unwrap_or_else(|error| {
                    log::error!("[mux-snapshot] encoding failed: {error}");
                    Bytes::from_static(b"null")
                })
            })
            .clone()
    }
}

/// One published mux change: the event clients receive, and whether it only
/// moved a working ticker, which the desk does not persist.
pub(super) struct PublishedFrame {
    pub(super) event: serde_json::Value,
    pub(super) ticker_only: bool,
}

pub(crate) struct PublishedMuxState {
    current: ArcSwap<Snapshot>,
}

impl PublishedMuxState {
    pub(crate) fn new(generation: u64, value: &impl Serialize) -> Result<Self, serde_json::Error> {
        Ok(Self {
            current: ArcSwap::from_pointee(Snapshot::new(generation, value)?),
        })
    }

    pub(crate) fn publish_startup(
        &self,
        generation: u64,
        value: &impl Serialize,
    ) -> Result<(), serde_json::Error> {
        let next = Arc::new(Snapshot::new(generation, value)?);
        let _ = self.current.rcu(|current| {
            if generation > current.latest {
                next.clone()
            } else {
                current.clone()
            }
        });
        Ok(())
    }

    pub(super) fn read(&self) -> Bytes {
        self.current.load().json()
    }

    pub(super) fn read_value(&self) -> serde_json::Value {
        self.current.load().value.as_ref().clone()
    }

    pub(crate) fn read_versioned(&self) -> (u64, Bytes) {
        let snapshot = self.current.load();
        (snapshot.generation, snapshot.json())
    }

    /// The current snapshot's bytes only if already encoded; never serializes.
    pub(crate) fn read_encoded(&self) -> Option<(u64, Bytes)> {
        let snapshot = self.current.load();
        let json = snapshot.json.get()?.clone();
        Some((snapshot.generation, json))
    }

    pub(super) fn publish_frame(
        &self,
        generation: u64,
        value: &impl Serialize,
    ) -> Result<Option<PublishedFrame>, serde_json::Error> {
        if generation <= self.current.load().latest {
            return Ok(None);
        }
        let value = Arc::new(serde_json::to_value(value)?);
        let mut changed: Option<Arc<Snapshot>> = None;
        let mut published_change = false;
        let previous = self.current.rcu(|current| {
            if generation <= current.latest {
                published_change = false;
                current.clone()
            } else if snapshots_equal(&value, &current.value) {
                published_change = false;
                Arc::new(Snapshot {
                    generation: current.generation,
                    latest: generation,
                    json: current.json.clone(),
                    value: current.value.clone(),
                })
            } else {
                published_change = true;
                changed
                    .get_or_insert_with(|| Arc::new(Snapshot::of(generation, value.clone())))
                    .clone()
            }
        });
        if !published_change {
            return Ok(None);
        }
        let (event, ticker_only) =
            status_delta::frame(previous.generation, &previous.value, generation, &value);
        if ticker_only.is_none() {
            // Clients refetch a structural change; encode it here, not on the reader's request.
            if let Some(next) = &changed {
                next.json();
            }
        }
        Ok(Some(PublishedFrame {
            event,
            ticker_only: ticker_only.unwrap_or(false),
        }))
    }

    #[cfg(test)]
    pub(super) fn publish_change(
        &self,
        generation: u64,
        value: &impl Serialize,
    ) -> Result<Option<serde_json::Value>, serde_json::Error> {
        self.publish_frame(generation, value)
            .map(|frame| frame.map(|frame| frame.event))
    }

    #[cfg(test)]
    pub(super) fn publish(
        &self,
        generation: u64,
        value: &impl Serialize,
    ) -> Result<bool, serde_json::Error> {
        self.publish_change(generation, value)
            .map(|event| event.is_some())
    }
}

impl super::ServiceContext {
    /// Published bytes, encoding them first if a status frame deferred that; the
    /// encode is O(state), so async callers use `published_mux_state_encoded` first.
    pub fn published_mux_state_versioned(&self) -> (u64, Bytes) {
        self.ext::<Arc<PublishedMuxState>>().read_versioned()
    }

    /// Published bytes only when already encoded: a cheap read safe on the async runtime.
    pub fn published_mux_state_encoded(&self) -> Option<(u64, Bytes)> {
        self.ext::<Arc<PublishedMuxState>>().read_encoded()
    }

    pub fn published_mux_state(&self) -> Bytes {
        self.ext::<Arc<PublishedMuxState>>().read()
    }
}

#[cfg(test)]
mod tests;
