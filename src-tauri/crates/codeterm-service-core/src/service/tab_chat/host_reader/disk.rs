use super::super::{
    chatbackend_history::{
        self,
        retained::{self, LoadedRows},
    },
    runtime_stored::frozen,
};
use super::*;
use parking_lot::Mutex;
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::Arc,
    time::SystemTime,
};

type Slot = Arc<Mutex<Option<State>>>;
type Stamp = Option<(String, u64, SystemTime)>;
type StoredStamp = (u64, Option<SystemTime>);
#[derive(Default)]
struct Disks(Mutex<HashMap<String, Slot>>);
struct State {
    binding: String,
    identity: String,
    epoch: String,
    source: Source,
}
enum Source {
    Stored {
        file: frozen::Source,
        adapter: Arc<dyn crate::agent::provider::AgentProvider>,
        locations: HashMap<String, (u64, u64, i64)>,
        windows: BTreeMap<u64, u64>,
        first: u64,
        stamp: Option<StoredStamp>,
    },
    Native {
        paths: Vec<PathBuf>,
        stamps: Vec<Stamp>,
    },
}

fn slot(svc: &ServiceContext, tab: &str) -> Slot {
    svc.ext_or_init(Disks::default)
        .0
        .lock()
        .entry(tab.into())
        .or_default()
        .clone()
}

pub(super) fn clear(svc: &ServiceContext, tab: &str) {
    svc.ext_or_init(Disks::default).0.lock().remove(tab);
}

fn stamps(paths: &[PathBuf]) -> Result<Vec<Stamp>, String> {
    paths
        .iter()
        .map(|path| match std::fs::metadata(path) {
            Ok(metadata) => Ok(Some((
                super::super::registry::durable_file_identity(path)
                    .map_err(|error| error.to_string())?
                    .as_str()
                    .to_owned(),
                metadata.len(),
                metadata.modified().map_err(|error| error.to_string())?,
            ))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        })
        .collect()
}

impl State {
    fn unchanged_for_attach(&self) -> bool {
        match &self.source {
            Source::Stored { file, stamp, .. } => {
                stamp.is_some() && stored_stamp(&file.path) == *stamp
            }
            Source::Native { .. } => true,
        }
    }

    fn validate(&self, svc: &ServiceContext, target: &Target) -> Result<(), String> {
        target.validate(svc)?;
        if self.binding != target.key || cached_runtime(svc, &target.tab.id) {
            return Err("Stopped transcript owner was replaced".into());
        }
        match &self.source {
            Source::Stored { file, .. } => file.validate(),
            Source::Native {
                paths,
                stamps: captured,
                ..
            } if stamps(paths)? == *captured => Ok(()),
            _ => Err("Stopped transcript files changed".into()),
        }
    }
}

fn stored_stamp(path: &std::path::Path) -> Option<StoredStamp> {
    std::fs::metadata(path)
        .ok()
        .map(|metadata| (metadata.len(), metadata.modified().ok()))
}

struct StoredRead {
    file: frozen::Source,
    page: frozen::Page,
    stamp: Option<StoredStamp>,
    stable: bool,
}

fn stored_read_once(
    svc: &ServiceContext,
    target: &Target,
    adapter: &dyn crate::agent::provider::AgentProvider,
    path: &std::path::Path,
) -> Result<Option<StoredRead>, String> {
    let stamp = stored_stamp(path);
    let Some((file, page)) =
        frozen::open_at(svc, &target.tab, adapter, &target.session, path.into())?
    else {
        return Ok(None);
    };
    let stable = stamp.is_some() && stored_stamp(path) == stamp;
    Ok(Some(StoredRead {
        file,
        page,
        stamp,
        stable,
    }))
}

fn stored_read(
    svc: &ServiceContext,
    target: &Target,
    adapter: &dyn crate::agent::provider::AgentProvider,
) -> Result<Option<StoredRead>, String> {
    let Some(path) = frozen::source_path(
        svc,
        &target.tab,
        adapter,
        target.tab.cwd.as_deref().unwrap_or_default(),
        &target.session,
    )?
    else {
        return Ok(None);
    };
    let Some(first) = stored_read_once(svc, target, adapter, &path)? else {
        return Ok(None);
    };
    if first.stable {
        return Ok(Some(first));
    }
    drop(first);
    stored_read_once(svc, target, adapter, &path)
}

pub(super) fn seed(svc: &ServiceContext, target: &Target) -> Result<bool, String> {
    if target.session.is_empty() {
        return Ok(false);
    }
    let owner = slot(svc, &target.tab.id);
    let mut state = owner.lock();
    if state.as_ref().is_some_and(|state| {
        state.validate(svc, target).is_ok()
            && state.unchanged_for_attach()
            && host::reader::current_cut(
                svc,
                &target.tab.id,
                &target.session,
                target.nonce.as_deref(),
            )
            .is_some_and(|cut| cut.epoch == state.epoch)
    }) {
        return Ok(true);
    }
    let cut = host::cut(svc, &target.tab.id);
    let Some(provider_id) = target.provider.as_deref() else {
        return Ok(false);
    };
    let adapter = svc
        .agent_registry
        .provider_arc(provider_id)
        .ok_or("Stopped transcript provider is unavailable")?;
    let stored = adapter
        .agent_runtime()
        .is_some_and(|capability| capability.stored_history);
    let (source, rows, older, fingerprint) = if stored {
        if let Some(StoredRead {
            file, page, stamp, ..
        }) = stored_read(svc, target, adapter.as_ref())?
        {
            let observed = svc.chat_registry.jsonl_source(&target.tab.id).observe(
                &target.session,
                &file.path,
                None,
                file.end,
            );
            let super::super::registry::SourceObservation::Present {
                incarnation: Some(incarnation),
                ..
            } = observed
            else {
                return Err("Stopped transcript file incarnation is unavailable".into());
            };
            let fingerprint = format!("{}:{}", incarnation.boot_id.as_str(), uuid::Uuid::new_v4());
            let mut locations = HashMap::new();
            let windows = BTreeMap::from([(page.start, page.end)]);
            let first = page.start;
            let rows = stored_rows(svc, target, &file, page, &mut locations)?;
            let older = if first == file.start {
                HostTranscriptOlder::Complete
            } else {
                HostTranscriptOlder::Available
            };
            (
                Source::Stored {
                    file,
                    adapter,
                    locations,
                    windows,
                    first,
                    stamp,
                },
                rows,
                older,
                fingerprint,
            )
        } else {
            return Ok(false);
        }
    } else {
        return native_seed(svc, target, &cut, &mut state);
    };
    let identity = format!("stopped:{}:{fingerprint}", target.key);
    target.validate(svc)?;
    if cached_runtime(svc, &target.tab.id) {
        return Err("Runtime replaced stopped transcript during read".into());
    }
    let page = host::reader::seed_rows(
        svc,
        &target.tab.id,
        &target.session,
        target.nonce.as_deref(),
        &identity,
        rows,
        older,
        &cut,
    )?;
    *state = Some(State {
        binding: target.key.clone(),
        identity,
        epoch: page.epoch,
        source,
    });
    Ok(true)
}

fn native_seed(
    svc: &ServiceContext,
    target: &Target,
    cut: &host::ReadCut,
    state: &mut Option<State>,
) -> Result<bool, String> {
    let provider = target
        .provider
        .as_deref()
        .ok_or("Stopped transcript provider is missing")?;
    if target.tab.context_epoch_archives.iter().any(|archive| {
        archive.provider == provider
            && archive.session_id == target.session
            && super::super::session_segments::is_retained_visit(archive)
    }) {
        return Err(
            "The cold retained transcript has no exact boundary for this returning visit".into(),
        );
    }
    let paths = vec![
        chatbackend_history::archive_rotated_path(provider, &target.session),
        chatbackend_history::runtime_path(provider, &target.session),
        chatbackend_history::archive_path(provider, &target.session),
    ];
    let before = stamps(&paths)?;
    let Some(page) = retained::page_before(&paths, &LoadedRows::default(), 0, 200, 1024 * 1024)
        .map_err(|error| error.to_string())?
    else {
        return Ok(false);
    };
    if stamps(&paths)? != before {
        return Err("Stopped transcript changed during initial read".into());
    }
    target.validate(svc)?;
    if cached_runtime(svc, &target.tab.id) {
        return Err("Runtime replaced stopped transcript during read".into());
    }
    let identity = serde_json::to_string(&("stopped-log", &target.key, &before))
        .map_err(|error| error.to_string())?;
    let older = if page.more {
        HostTranscriptOlder::Available
    } else if page.lost {
        HostTranscriptOlder::Lost
    } else {
        HostTranscriptOlder::Complete
    };
    let page = host::reader::seed_rows(
        svc,
        &target.tab.id,
        &target.session,
        target.nonce.as_deref(),
        &identity,
        page.messages,
        older,
        cut,
    )?;
    *state = Some(State {
        binding: target.key.clone(),
        identity,
        epoch: page.epoch,
        source: Source::Native {
            paths,
            stamps: before,
        },
    });
    Ok(true)
}

fn stored_rows(
    svc: &ServiceContext,
    target: &Target,
    file: &frozen::Source,
    page: frozen::Page,
    locations: &mut HashMap<String, (u64, u64, i64)>,
) -> Result<Vec<ChatMsg>, String> {
    if file.end > 1_u64 << 40 || page.rows.len() as u64 > page.end.saturating_sub(page.start) {
        return Err("Stopped stored source exceeds sequence range".into());
    }
    let mut rows = super::super::session_segments::current_visit_prefix(
        svc,
        &target.tab,
        page.rows,
        page.start,
    )?;
    if locations.len().saturating_add(
        rows.iter()
            .filter(|row| !locations.contains_key(&row.id))
            .count(),
    ) > 32768
    {
        return Err("Stopped source locator budget is exhausted".into());
    }
    for (index, row) in rows.iter_mut().enumerate() {
        let seq = page.start as i64 - file.end as i64 + index as i64;
        row.seq = locations
            .entry(row.id.clone())
            .or_insert((page.start, page.end, seq))
            .2;
        row.interactive.clear();
    }
    Ok(rows)
}

pub(super) fn page(
    svc: &ServiceContext,
    target: &Target,
    epoch: &str,
    requested: &HostTranscriptTarget,
) -> Result<HostTranscriptPageResult, String> {
    let owner = slot(svc, &target.tab.id);
    let mut held = owner.lock();
    let Some(state) = held
        .as_mut()
        .filter(|state| state.epoch == epoch && state.validate(svc, target).is_ok())
    else {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged,
        });
    };
    let cut = host::cut(svc, &target.tab.id);
    if cut.epoch.as_deref() != Some(epoch) {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged,
        });
    }
    let (rows, older) = match &mut state.source {
        Source::Native { paths, .. } => {
            let Some(page) = retained::page_at_id(paths, requested, 200, 1024 * 1024, 0)
                .map_err(|error| error.to_string())?
            else {
                return Ok(HostTranscriptPageResult::Unavailable {
                    reason: HostTranscriptUnavailable::NotFound,
                });
            };
            let older = if page.more {
                HostTranscriptOlder::Available
            } else if page.lost {
                HostTranscriptOlder::Lost
            } else {
                HostTranscriptOlder::Complete
            };
            (page.messages, older)
        }
        Source::Stored {
            file,
            adapter,
            locations,
            windows,
            first,
            ..
        } => {
            return stored_page(
                svc,
                target,
                epoch,
                requested,
                &state.identity,
                file,
                adapter.as_ref(),
                locations,
                windows,
                first,
            );
        }
    };
    state.validate(svc, target)?;
    let page = host::reader::seed_rows(
        svc,
        &target.tab.id,
        &target.session,
        target.nonce.as_deref(),
        &state.identity,
        rows,
        older,
        &cut,
    )?;
    if page.epoch != epoch {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged,
        });
    }
    Ok(HostTranscriptPageResult::Page { page })
}

#[allow(clippy::too_many_arguments)]
fn stored_page(
    svc: &ServiceContext,
    target: &Target,
    epoch: &str,
    requested: &HostTranscriptTarget,
    identity: &str,
    file: &frozen::Source,
    adapter: &dyn crate::agent::provider::AgentProvider,
    locations: &mut HashMap<String, (u64, u64, i64)>,
    windows: &mut BTreeMap<u64, u64>,
    first: &mut u64,
) -> Result<HostTranscriptPageResult, String> {
    let id = match requested {
        HostTranscriptTarget::Before { id }
        | HostTranscriptTarget::After { id }
        | HostTranscriptTarget::Around { id } => id,
    };
    let Some(&(mut start, mut end, seq)) = locations.get(id) else {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::HistoryUnavailable,
        });
    };
    let mut before = false;
    for _ in 0..32 {
        let cut = host::cut(svc, &target.tab.id);
        if cut.epoch.as_deref() != Some(epoch) {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::EpochChanged,
            });
        }
        let window = if before {
            file.before(adapter, start)?
        } else {
            file.range(adapter, start, end)?
        };
        start = window.start;
        end = window.end;
        if windows.len() >= 32768 && !windows.contains_key(&start) {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::HistoryUnavailable,
            });
        }
        windows.insert(start, end);
        *first = (*first).min(start);
        let rows = stored_rows(svc, target, file, window, locations)?;
        let older = if start <= file.start {
            HostTranscriptOlder::Complete
        } else {
            HostTranscriptOlder::Available
        };
        target.validate(svc)?;
        file.validate()?;
        if cached_runtime(svc, &target.tab.id) {
            return Err("Runtime replaced stopped transcript during read".into());
        }
        let page = host::reader::seed_rows_at(
            svc,
            &target.tab.id,
            &target.session,
            target.nonce.as_deref(),
            identity,
            rows,
            older,
            &cut,
            Some((requested, seq)),
        )?;
        if page.epoch != epoch {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::EpochChanged,
            });
        }
        if matches!(requested, HostTranscriptTarget::Around { .. })
            && !page.rows.iter().any(|row| row.id == *id)
        {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::NotFound,
            });
        }
        if !page.rows.is_empty() {
            return Ok(HostTranscriptPageResult::Page { page });
        }
        match requested {
            HostTranscriptTarget::Before { .. } if start > file.start => {
                before = true;
            }
            HostTranscriptTarget::After { .. } if end < file.end => {
                let Some(next_end) = windows
                    .get(&end)
                    .copied()
                    .filter(|next_end| *next_end > end)
                else {
                    return Ok(HostTranscriptPageResult::Unavailable {
                        reason: HostTranscriptUnavailable::HistoryUnavailable,
                    });
                };
                start = end;
                end = next_end;
                before = false;
            }
            _ => return Ok(HostTranscriptPageResult::Page { page }),
        }
    }
    Ok(HostTranscriptPageResult::Unavailable {
        reason: HostTranscriptUnavailable::HistoryUnavailable,
    })
}
