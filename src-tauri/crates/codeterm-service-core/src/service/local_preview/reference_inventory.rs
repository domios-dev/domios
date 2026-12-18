use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::SystemTime;

use parking_lot::Mutex;
use serde::Serialize;

use super::{references, tab_authority, TabAuthority};
use crate::service::{
    tab_chat::{
        jsonl_kernel,
        registry::{JsonlSource, SourceIncarnation, SourceObservation},
    },
    ServiceContext,
};

mod grants;

const MAX_ENTRIES: usize = 32;
const MAX_REFERENCE_BYTES: usize = 512 * 1024;
const CHUNK_BYTES: u64 = 1024 * 1024;
pub const INDEXING: &str = "Preview references are indexing";

#[derive(Clone, PartialEq)]
struct Source {
    authority: TabAuthority,
    provider: String,
    session: String,
    path: PathBuf,
}

#[derive(Clone, Serialize)]
pub struct Preparation {
    pub state: &'static str,
    pub index_id: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub waited: bool,
}

#[derive(Default)]
struct State {
    references: Arc<HashSet<String>>,
    offset: u64,
    total: u64,
    modified: Option<SystemTime>,
    incarnation: Option<SourceIncarnation>,
    running: bool,
    complete: bool,
    error: Option<String>,
    index_id: String,
}

struct Entry {
    source: Source,
    file: JsonlSource,
    cancelled: AtomicBool,
    state: Mutex<State>,
    notify: Arc<tokio::sync::Notify>,
}

pub struct Prepared {
    pub preparation: Preparation,
    waiter: Option<(Arc<Entry>, String)>,
}

impl Prepared {
    /// Waits without holding any lock until this preparation's indexing run settles
    /// (or `deadline` elapses), so clients without a tab event stream receive `"ready"`
    /// directly in the `POST /preview/prepare` reply.
    pub async fn wait_bounded(self, deadline: std::time::Duration) -> Result<Preparation, String> {
        let Some((entry, index_id)) = self.waiter else {
            return Ok(self.preparation);
        };
        let timeout = tokio::time::sleep(deadline);
        tokio::pin!(timeout);
        loop {
            let notified = entry.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = entry.state.lock();
                if entry.cancelled.load(Ordering::Acquire) {
                    return Err("Preview session changed".into());
                }
                if !state.running {
                    if let Some(error) = &state.error {
                        return Err(error.clone());
                    }
                    return Ok(Preparation {
                        state: if state.complete { "ready" } else { "failed" },
                        index_id: state.index_id.clone(),
                        waited: true,
                    });
                }
                if state.index_id != index_id {
                    return Ok(Preparation {
                        state: "indexing",
                        index_id: state.index_id.clone(),
                        waited: true,
                    });
                }
            }
            tokio::select! {
                _ = &mut notified => {}
                _ = &mut timeout => {
                    let current_id = entry.state.lock().index_id.clone();
                    return Ok(Preparation {
                        state: "indexing",
                        index_id: if current_id.is_empty() { index_id } else { current_id },
                        waited: true,
                    });
                }
            }
        }
    }
}

#[derive(Default)]
pub struct ReferenceInventory {
    entries: Mutex<HashMap<String, Arc<Entry>>>,
    /// Loaded from disk on first use.
    grants: Mutex<Option<grants::Grants>>,
}

impl ReferenceInventory {
    pub fn drop_tab(&self, tab: &str) {
        if let Some(entry) = self.entries.lock().remove(tab) {
            entry.cancelled.store(true, Ordering::Release);
            entry.notify.notify_waiters();
        }
    }

    fn entry(&self, tab: &str, source: Source) -> Result<Arc<Entry>, String> {
        let mut entries = self.entries.lock();
        if let Some(entry) = entries.get(tab) {
            if entry.source == source {
                return Ok(entry.clone());
            }
            entry.cancelled.store(true, Ordering::Release);
            entry.notify.notify_waiters();
        }
        if !entries.contains_key(tab) && entries.len() >= MAX_ENTRIES {
            let idle = entries.iter().find_map(|(tab, entry)| {
                entry
                    .state
                    .try_lock()
                    .filter(|state| !state.running)
                    .map(|_| tab.clone())
            });
            let idle = idle.ok_or("Preview reference inventory capacity exceeded")?;
            entries.remove(&idle);
        }
        let entry = Arc::new(Entry {
            source,
            file: JsonlSource::default(),
            cancelled: AtomicBool::new(false),
            state: Mutex::new(State::default()),
            notify: Arc::new(tokio::sync::Notify::new()),
        });
        entries.insert(tab.to_owned(), entry.clone());
        Ok(entry)
    }

    pub fn memory_stats(&self) -> serde_json::Value {
        let Some(entries) = self.entries.try_lock() else {
            return serde_json::json!({"busy":true});
        };
        let bytes: usize = entries
            .values()
            .filter_map(|entry| entry.state.try_lock())
            .map(|state| reference_bytes(&state.references))
            .sum();
        serde_json::json!({"entries":entries.len(), "reference_bytes":bytes,
            "max_entries":MAX_ENTRIES, "max_reference_bytes_per_entry":MAX_REFERENCE_BYTES})
    }
}

fn reference_bytes(paths: &HashSet<String>) -> usize {
    paths.capacity() * std::mem::size_of::<String>()
        + paths.iter().map(String::capacity).sum::<usize>()
}

fn source(svc: &ServiceContext, tab: &str) -> Result<Option<Source>, String> {
    let authority = tab_authority(svc, tab)?;
    if authority.backing != crate::multiplexer::types::TabBacking::Pty {
        return Ok(None);
    }
    let (Some(provider), Some(session)) = (&authority.provider, &authority.session) else {
        return Ok(None);
    };
    let path = svc
        .agent_registry
        .with_provider(provider, |provider| {
            (!provider.uses_structured_chat())
                .then(|| {
                    provider
                        .session_jsonl_path(authority.cwd.as_deref().unwrap_or_default(), session)
                })
                .flatten()
        })
        .flatten();
    let provider = provider.clone();
    let session = session.clone();
    Ok(path.map(|path| Source {
        provider,
        session,
        authority,
        path,
    }))
}

fn observe(entry: &Entry, state: &State) -> Result<(SourceIncarnation, bool), String> {
    match entry.file.observe(
        &entry.source.session,
        &entry.source.path,
        state.incarnation.as_ref(),
        state.offset,
    ) {
        SourceObservation::Present {
            incarnation: Some(incarnation),
            restart,
        } => Ok((incarnation, restart)),
        _ => Err("Preview transcript is unavailable".into()),
    }
}

fn current(entry: &Entry, state: &State) -> Result<bool, String> {
    let meta = std::fs::metadata(&entry.source.path).map_err(|error| error.to_string())?;
    let (incarnation, restart) = observe(entry, state)?;
    Ok(state.complete
        && !restart
        && state.incarnation.as_ref() == Some(&incarnation)
        && state.total == meta.len()
        && state.modified == meta.modified().ok())
}

pub fn prepare(svc: &ServiceContext, tab: &str) -> Result<Preparation, String> {
    prepare_waitable(svc, tab).map(|prepared| prepared.preparation)
}

pub fn prepare_waitable(svc: &ServiceContext, tab: &str) -> Result<Prepared, String> {
    let Some(source) = source(svc, tab)? else {
        return Ok(Prepared {
            preparation: Preparation {
                state: "ready",
                index_id: String::new(),
                waited: false,
            },
            waiter: None,
        });
    };
    let entry = svc.chat_registry.preview_references.entry(tab, source)?;
    let mut state = entry.state.lock();
    if state.running {
        let index_id = state.index_id.clone();
        drop(state);
        return Ok(Prepared {
            preparation: Preparation {
                state: "indexing",
                index_id: index_id.clone(),
                waited: false,
            },
            waiter: Some((entry, index_id)),
        });
    }
    if std::fs::metadata(&entry.source.path)
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        *state = State::default();
        return Ok(Prepared {
            preparation: Preparation {
                state: "ready",
                index_id: String::new(),
                waited: false,
            },
            waiter: None,
        });
    }
    if current(&entry, &state)? {
        return Ok(Prepared {
            preparation: Preparation {
                state: "ready",
                index_id: state.index_id.clone(),
                waited: false,
            },
            waiter: None,
        });
    }
    if state.error.is_some() {
        let grew = std::fs::metadata(&entry.source.path)
            .map(|meta| meta.len() > state.total)
            .unwrap_or(false);
        if grew {
            state.error = None;
        } else if let Some(error) = state.error.clone() {
            return Err(error);
        }
    }
    state.running = true;
    state.index_id = uuid::Uuid::new_v4().to_string();
    let index_id = state.index_id.clone();
    drop(state);
    let worker = entry.clone();
    let svc = svc.clone();
    let tab = tab.to_owned();
    crate::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let result = build_or_fail(&svc, &tab, &worker);
        let mut state = worker.state.lock();
        state.running = false;
        state.error = result.as_ref().err().cloned();
        state.complete = result.is_ok();
        let index_id = state.index_id.clone();
        log::debug!(
            "[preview.index] tab={} elapsed_ms={} indexed_bytes={} references={} ok={}",
            tab,
            started.elapsed().as_millis(),
            state.offset,
            state.references.len(),
            result.is_ok()
        );
        drop(state);
        worker.notify.notify_waiters();
        svc.ui.emit(
            &format!("preview-index-state-{tab}"),
            serde_json::json!({
                "index_id":index_id, "state":if result.is_ok() {"ready"} else {"failed"}
            }),
        );
    });
    Ok(Prepared {
        preparation: Preparation {
            state: "indexing",
            index_id: index_id.clone(),
            waited: false,
        },
        waiter: Some((entry, index_id)),
    })
}

/// Incrementally indexes newly appended JSONL bytes when a read misses the warm reference set.
/// Returns `Ok(None)` without parsing when the file has not grown.
pub fn catch_up_if_grown(
    svc: &ServiceContext,
    tab: &str,
) -> Result<Option<Arc<HashSet<String>>>, String> {
    let Some(source) = source(svc, tab)? else {
        return Ok(None);
    };
    let entry = svc.chat_registry.preview_references.entry(tab, source)?;
    {
        let mut state = entry.state.lock();
        // Cards opened together share one catch-up; the rest must wait for it, not miss their path.
        if state.running {
            return Err(INDEXING.into());
        }
        if !state.complete || state.error.is_some() {
            return Ok(None);
        }
        let meta = std::fs::metadata(&entry.source.path).map_err(|error| error.to_string())?;
        if meta.len() <= state.total {
            return Ok(None);
        }
        state.running = true;
        state.index_id = uuid::Uuid::new_v4().to_string();
    }
    let result = build_or_fail(svc, tab, &entry);
    let (references, index_id) = {
        let mut state = entry.state.lock();
        state.running = false;
        state.error = result.as_ref().err().cloned();
        state.complete = result.is_ok();
        (state.references.clone(), state.index_id.clone())
    };
    entry.notify.notify_waiters();
    svc.ui.emit(
        &format!("preview-index-state-{tab}"),
        serde_json::json!({
            "index_id": index_id,
            "state": if result.is_ok() { "ready" } else { "failed" }
        }),
    );
    result.map(|()| Some(references))
}

pub fn lookup(svc: &ServiceContext, tab: &str) -> Result<Option<Arc<HashSet<String>>>, String> {
    let Some(source) = source(svc, tab)? else {
        return Ok(None);
    };
    let entry = svc.chat_registry.preview_references.entry(tab, source)?;
    let state = entry.state.lock();
    if std::fs::metadata(&entry.source.path)
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(Some(Arc::default()));
    }
    if let Some(error) = &state.error {
        return Err(error.clone());
    }
    let meta = std::fs::metadata(&entry.source.path).map_err(|error| error.to_string())?;
    let (incarnation, restart) = observe(&entry, &state)?;
    if !state.complete
        || restart
        || state.incarnation.as_ref() != Some(&incarnation)
        || meta.len() < state.total
        || (meta.len() == state.total && meta.modified().ok() != state.modified)
    {
        return Err(INDEXING.into());
    }
    Ok(Some(state.references.clone()))
}

/// A panicking transcript reader must fail the index, not leave it running forever.
fn build_or_fail(svc: &ServiceContext, tab: &str, entry: &Entry) -> Result<(), String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(svc, tab, entry)))
        .unwrap_or_else(|_| Err("Session transcript is unavailable".into()))
}

fn build(svc: &ServiceContext, tab: &str, entry: &Entry) -> Result<(), String> {
    let meta = std::fs::metadata(&entry.source.path).map_err(|error| error.to_string())?;
    let total = meta.len();
    let mut state = entry.state.lock();
    let (incarnation, restart) = observe(entry, &state)?;
    if restart
        || state.incarnation.as_ref() != Some(&incarnation)
        || total < state.total
        || (total == state.total && state.modified != meta.modified().ok())
    {
        state.references = Arc::default();
        state.offset = 0;
    }
    let mut paths = (*state.references).clone();
    let mut offset = state.offset;
    drop(state);
    while offset < total {
        if entry.cancelled.load(Ordering::Acquire)
            || entry.source.authority != tab_authority(svc, tab)?
        {
            return Err("Preview session changed".into());
        }
        let delta = svc
            .agent_registry
            .with_provider(&entry.source.provider, |provider| {
                jsonl_kernel::try_delta(
                    provider,
                    &entry.source.path,
                    offset,
                    CHUNK_BYTES.min(total - offset),
                )
            })
            .ok_or("Session provider is unavailable")??
            .ok_or("Session transcript is unavailable")?;
        if delta.new_offset <= offset {
            break;
        }
        if delta.new_offset > total {
            return Err("Preview transcript changed".into());
        }
        for (ordinal, rich) in delta.messages.iter().enumerate() {
            let rows: Vec<_> = crate::service::tab_chat::rich_to_chat_msgs_at(
                rich,
                crate::service::tab_chat::RowOrigin::at(offset, ordinal),
            )
            .into_iter()
            .map(crate::agent::chat_types::ChatMsg::with_segments)
            .collect();
            paths.extend(references::referenced_paths(
                &rows,
                entry.source.authority.cwd.as_deref(),
            ));
        }
        if reference_bytes(&paths) > MAX_REFERENCE_BYTES {
            return Err("Preview reference index capacity exceeded".into());
        }
        offset = delta.new_offset;
    }
    if entry.cancelled.load(Ordering::Acquire) || entry.source.authority != tab_authority(svc, tab)?
    {
        return Err("Preview session changed".into());
    }
    let mut state = entry.state.lock();
    let final_state = State {
        offset,
        incarnation: Some(incarnation.clone()),
        ..State::default()
    };
    let (observed, restart) = observe(entry, &final_state)?;
    if restart || observed != incarnation {
        return Err("Preview transcript changed".into());
    }
    state.references = paths.into();
    state.offset = offset;
    state.total = total;
    state.modified = meta.modified().ok();
    state.incarnation = Some(incarnation);
    Ok(())
}

#[cfg(test)]
mod tests;
