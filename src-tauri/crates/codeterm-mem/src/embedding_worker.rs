use crate::embedder::local::LocalModel;
use crate::embedding_model::EmbeddingModel;
use parking_lot::Mutex;
use std::cell::Cell;
use std::sync::{mpsc, Arc, OnceLock};
use std::time::{Duration, Instant};

const QUEUE_CAPACITY: usize = 64;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const QUERY_BURST: usize = 8;
const IDLE_UNLOAD_AFTER: Duration = Duration::from_secs(300);
const INTERACTIVE_CPU_THREADS: usize = 2;
const BULK_CPU_THREADS: usize = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lane {
    Interactive,
    Bulk,
}

impl Lane {
    fn cpu_threads(self) -> usize {
        match self {
            Self::Interactive => INTERACTIVE_CPU_THREADS,
            Self::Bulk => BULK_CPU_THREADS,
        }
    }
}

struct ScheduledRequest {
    lane: Lane,
    request: Request,
}

enum NextEvent {
    Request(ScheduledRequest),
    WakeOnly,
    IdleTimeout,
}

mod priority;
type Reply = mpsc::SyncSender<Result<Vec<f32>, String>>;

struct Request {
    model: &'static LocalModel,
    text: String,
    reply: Reply,
    caller: String,
}

struct Worker {
    bulk: mpsc::SyncSender<Request>,
    query: mpsc::SyncSender<Request>,
    wake: mpsc::SyncSender<()>,
    residency: Arc<Mutex<Option<Vec<String>>>>,
}

struct Receivers {
    queries: Cell<usize>,
    bulk: mpsc::Receiver<Request>,
    query: mpsc::Receiver<Request>,
    wake: mpsc::Receiver<()>,
    residency: Arc<Mutex<Option<Vec<String>>>>,
    #[cfg(test)]
    waiting: Option<mpsc::Sender<()>>,
}

fn channels() -> (Worker, Receivers) {
    let (bulk, bulk_rx) = mpsc::sync_channel(QUEUE_CAPACITY);
    let (query, query_rx) = mpsc::sync_channel(QUEUE_CAPACITY);
    let (wake, wake_rx) = mpsc::sync_channel(1);
    let residency = Arc::new(Mutex::new(None));
    (
        Worker {
            bulk,
            query,
            wake,
            residency: residency.clone(),
        },
        Receivers {
            queries: Cell::new(0),
            bulk: bulk_rx,
            query: query_rx,
            wake: wake_rx,
            residency,
            #[cfg(test)]
            waiting: None,
        },
    )
}

impl Worker {
    fn start() -> Result<Self, String> {
        let (worker, receivers) = channels();
        std::thread::Builder::new()
            .name("mem-embed".into())
            .spawn(move || {
                let _ = codeterm_util::thread_priority::lower_current("mem-embed");
                run(
                    receivers,
                    cpu_pool_for,
                    EmbeddingModel::load,
                    EmbeddingModel::embed,
                )
            })
            .map_err(|e| format!("start embedding worker: {e}"))?;
        Ok(worker)
    }

    fn embed(
        &self,
        model: &'static LocalModel,
        text: &str,
        query: bool,
    ) -> Result<Vec<f32>, String> {
        let (reply, response) = mpsc::sync_channel(1);
        let request = Request {
            model,
            text: text.into(),
            reply,
            caller: format!(
                "{}:{}",
                std::thread::current().name().unwrap_or("unnamed"),
                if query { "query" } else { "passage" }
            ),
        };
        if query {
            self.query
                .try_send(request)
                .map_err(|e| format!("embedding query queue unavailable: {e}"))?;
        } else {
            self.bulk
                .try_send(request)
                .map_err(|e| format!("embedding busy: {e}"))?;
        }
        let _ = self.wake.try_send(());
        response
            .recv_timeout(REQUEST_TIMEOUT)
            .map_err(|e| format!("embedding response unavailable: {e}"))?
    }
}

impl Receivers {
    fn try_next(&self) -> Option<ScheduledRequest> {
        if self.queries.get() >= QUERY_BURST {
            if let Ok(request) = self.bulk.try_recv() {
                self.queries.set(0);
                return Some(ScheduledRequest {
                    lane: Lane::Bulk,
                    request,
                });
            }
        }
        if let Ok(request) = self.query.try_recv() {
            self.queries.set(self.queries.get().saturating_add(1));
            return Some(ScheduledRequest {
                lane: Lane::Interactive,
                request,
            });
        }
        let request = self.bulk.try_recv().ok()?;
        self.queries.set(0);
        Some(ScheduledRequest {
            lane: Lane::Bulk,
            request,
        })
    }

    fn next_event(&self, idle_timeout: Option<Duration>) -> Result<NextEvent, mpsc::RecvError> {
        let woke = self.wake.try_recv().is_ok();
        if let Some(request) = self.try_next() {
            return Ok(NextEvent::Request(request));
        }
        self.queries.set(0);
        if woke {
            return Ok(NextEvent::WakeOnly);
        }
        #[cfg(test)]
        if let Some(waiting) = &self.waiting {
            let _ = waiting.send(());
        }
        match idle_timeout {
            None => {
                self.wake.recv()?;
                Ok(match self.try_next() {
                    Some(request) => NextEvent::Request(request),
                    None => NextEvent::WakeOnly,
                })
            }
            Some(timeout) => match self.wake.recv_timeout(timeout) {
                Ok(()) => Ok(match self.try_next() {
                    Some(request) => NextEvent::Request(request),
                    None => NextEvent::WakeOnly,
                }),
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(match self.try_next() {
                    Some(request) => NextEvent::Request(request),
                    None => NextEvent::IdleTimeout,
                }),
                Err(mpsc::RecvTimeoutError::Disconnected) => Err(mpsc::RecvError),
            },
        }
    }

    #[cfg(test)]
    fn next(&self) -> Result<Request, mpsc::RecvError> {
        loop {
            if let NextEvent::Request(scheduled) = self.next_event(None)? {
                return Ok(scheduled.request);
            }
        }
    }
}

static WORKER: OnceLock<Result<Worker, String>> = OnceLock::new();

fn worker() -> Result<&'static Worker, String> {
    WORKER
        .get_or_init(Worker::start)
        .as_ref()
        .map_err(Clone::clone)
}

pub(crate) fn retain_models(models: Vec<String>) {
    if let Ok(worker) = worker() {
        let mut residency = worker.residency.lock();
        if residency.as_ref() == Some(&models) {
            return;
        }
        *residency = Some(models);
        drop(residency);
        let _ = worker.wake.try_send(());
    }
}

#[derive(Default)]
struct ModelCache<M> {
    entries: Vec<(&'static LocalModel, M)>,
}

impl<M> ModelCache<M> {
    fn retain(&mut self, models: &Option<Vec<String>>) {
        if let Some(models) = models {
            self.entries
                .retain(|(descriptor, _)| models.iter().any(|id| id == descriptor.model));
        }
    }
}

pub(crate) fn embed(
    model: &'static LocalModel,
    text: &str,
    query: bool,
) -> Result<Vec<f32>, String> {
    worker()?.embed(model, text, query)
}

fn cpu_pool_for(lane: Lane) -> rayon::ThreadPoolBuilder {
    rayon::ThreadPoolBuilder::new()
        .num_threads(lane.cpu_threads())
        .thread_name(|index| format!("mem-embed-cpu-{index}"))
        .start_handler(|_| priority::lower())
}

fn run<M: Sync>(
    receivers: Receivers,
    pool: impl Fn(Lane) -> rayon::ThreadPoolBuilder,
    load: impl Fn(&'static LocalModel) -> Result<M, String>,
    forward: impl Fn(&M, &str) -> Result<Vec<f32>, String> + Sync,
) {
    run_with_idle_timeout(receivers, IDLE_UNLOAD_AFTER, pool, load, forward);
}

fn run_with_idle_timeout<M: Sync>(
    receivers: Receivers,
    idle_unload_after: Duration,
    pool: impl Fn(Lane) -> rayon::ThreadPoolBuilder,
    load: impl Fn(&'static LocalModel) -> Result<M, String>,
    forward: impl Fn(&M, &str) -> Result<Vec<f32>, String> + Sync,
) {
    let mut model = ModelCache {
        entries: Vec::new(),
    };
    let mut last_activity: Option<Instant> = None;
    loop {
        model.retain(&receivers.residency.lock());
        if model.entries.is_empty() {
            last_activity = None;
        }
        let wait_limit = if model.entries.is_empty() {
            None
        } else {
            let since = *last_activity.get_or_insert_with(Instant::now);
            Some(idle_unload_after.saturating_sub(since.elapsed()))
        };
        let Ok(event) = receivers.next_event(wait_limit) else {
            break;
        };
        model.retain(&receivers.residency.lock());
        let mut pending = match event {
            NextEvent::Request(scheduled) => Some(scheduled),
            NextEvent::WakeOnly => continue,
            NextEvent::IdleTimeout => {
                if !model.entries.is_empty() {
                    let count = model.entries.len();
                    model.entries.clear();
                    log::debug!(
                        "[embed] unloaded {count} idle candle model(s) after {:?}",
                        idle_unload_after
                    );
                }
                last_activity = None;
                continue;
            }
        };
        while let Some(first) = pending.take() {
            let lane = first.lane;
            let mut current = Some(first);
            // Scoped workers are joined before switching lanes or blocking on the channel.
            let result = pool(lane).build_scoped(
                |thread| thread.run(),
                |pool| {
                    let mut deferred = None;
                    while let Some(scheduled) = current.take() {
                        process(
                            &mut model,
                            &receivers.residency,
                            scheduled.request,
                            &load,
                            |model, text| pool.install(|| forward(model, text)),
                        );
                        if let Some(next) = receivers.try_next() {
                            if next.lane == lane {
                                current = Some(next);
                            } else {
                                deferred = Some(next);
                            }
                        }
                    }
                    deferred
                },
            );
            match result {
                Ok(deferred) => pending = deferred,
                Err(error) => {
                    if let Some(scheduled) = current {
                        let _ = scheduled
                            .request
                            .reply
                            .send(Err(format!("start embedding CPU pool: {error}")));
                    }
                }
            }
        }
        if !model.entries.is_empty() {
            last_activity = Some(Instant::now());
        }
    }
}

fn process<M>(
    model: &mut ModelCache<M>,
    residency: &Mutex<Option<Vec<String>>>,
    request: Request,
    load: &impl Fn(&'static LocalModel) -> Result<M, String>,
    forward: impl FnOnce(&M, &str) -> Result<Vec<f32>, String>,
) {
    let policy = residency.lock().clone();
    model.retain(&policy);
    if policy
        .as_ref()
        .is_some_and(|ids| !ids.iter().any(|id| id == request.model.model))
    {
        let _ = request.reply.send(Err("embedding model retired".into()));
        return;
    }
    if !model
        .entries
        .iter()
        .any(|(loaded, _)| loaded.model == request.model.model)
    {
        let capacity = policy.as_ref().map_or(1, |ids| ids.len().clamp(1, 2));
        if model.entries.len() >= capacity {
            model.entries.remove(0);
        }
        match load(request.model) {
            Ok(loaded) => {
                model.entries.push((request.model, loaded));
                log::debug!(
                    "[embed] loaded candle model {} pid={} caller={} resident={}",
                    request.model.model,
                    std::process::id(),
                    request.caller,
                    model.entries.len()
                );
            }
            Err(error) => {
                log::warn!("[embed] model unavailable: {error}");
                let _ = request.reply.send(Err(error));
                return;
            }
        }
    }
    let result = model
        .entries
        .iter()
        .find(|(loaded, _)| loaded.model == request.model.model)
        .ok_or_else(|| "embedding model unavailable".into())
        .and_then(|(_, model)| forward(model, &request.text));
    let _ = request.reply.send(result);
}

#[cfg(test)]
mod tests;
