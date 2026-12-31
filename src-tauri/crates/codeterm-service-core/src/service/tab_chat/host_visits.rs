//! Blocking, visit-scoped history pages. The caller supplies the authoritative owner's cut/journal.
use super::{host_page_edge, session_segments, ChatMsg};
use crate::{multiplexer::types::Tab, service::ServiceContext};
use codeterm_types::host_transcript::{
    HostTranscriptCut, HostTranscriptOlder, HostTranscriptPage, HostTranscriptPageResult,
    HostTranscriptTarget, HostTranscriptUnavailable,
};
use parking_lot::Mutex;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

mod source;
use source::Source;
#[cfg(test)]
mod tests;

pub const MIN_SEQUENCE: i64 = -(1_i64 << 53) + 1;
const PAGE_ROWS: usize = 200;
const PAGE_BYTES: usize = 1024 * 1024;
const MAX_ROWS: usize = 8192;
const MAX_BYTES: usize = 32 * 1024 * 1024;

type Slot = Arc<Mutex<Option<Source>>>;
#[derive(Default)]
struct Sources(Mutex<HashMap<String, Slot>>);

fn slot(svc: &ServiceContext, tab: &str) -> Slot {
    svc.ext_or_init(Sources::default)
        .0
        .lock()
        .entry(tab.into())
        .or_default()
        .clone()
}

pub fn clear(svc: &ServiceContext, tab: &str) {
    svc.ext_or_init(Sources::default).0.lock().remove(tab);
}

pub fn owns_id(svc: &ServiceContext, tab: &str, epoch: &str, id: &str) -> bool {
    let owner = slot(svc, tab);
    let source = owner.lock();
    source
        .as_ref()
        .is_some_and(|source| source.epoch == epoch && source.owns_id(id))
}

fn unavailable(reason: HostTranscriptUnavailable) -> HostTranscriptPageResult {
    HostTranscriptPageResult::Unavailable { reason }
}

pub(crate) fn changed_scope(
    requested_epoch: &str,
    current: Option<&HostTranscriptCut>,
) -> HostTranscriptPageResult {
    unavailable(if current.is_some_and(|cut| cut.epoch == requested_epoch) {
        HostTranscriptUnavailable::HistoryUnavailable
    } else {
        HostTranscriptUnavailable::EpochChanged
    })
}

fn binding(svc: &ServiceContext, tab: &str) -> Result<(Tab, String), String> {
    let target = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("History tab has closed")?;
    let mut archives = target.context_epoch_archives.clone();
    for archive in &mut archives {
        if let Some(visit) = &mut archive.visit {
            visit.last_used_ms = 0;
            visit.model = None;
            visit.session_name = None;
        }
    }
    let inherited_store = target.fork_source_session_id.as_ref().map(|_| {
        let profile = crate::service::agent_runtime::launch_profile::of_tab(&target);
        let valid = target
            .restorable_launch
            .session_store
            .as_ref()
            .is_none_or(|store| {
                target.agent_type.as_deref() == Some(store.provider.as_str())
                    && (store.profile.is_none() || store.profile == profile)
            });
        let overlay = crate::service::agent_runtime::session_store::overlay_for_binding(
            target.restorable_launch.session_store.as_ref(),
        )
        .or_else(|| {
            target.agent_type.as_deref().and_then(|provider| {
                crate::service::agent_runtime::session_store::default_overlay_for_provider(
                    svc, provider,
                )
            })
        });
        (
            overlay.map(|overlay| overlay.as_ref().clone()),
            profile,
            valid,
        )
    });
    let identity = serde_json::to_string(&(
        &target.session_binding_nonce,
        &target.agent_type,
        &target.agent_session_id,
        &target.cwd,
        target
            .restorable_launch
            .account_id
            .as_deref()
            .filter(|id| !id.is_empty() && *id != "default"),
        &target.restorable_launch.account_namespace,
        inherited_store,
        &archives,
        &target.fork_source_session_id,
        target
            .agent_runtime_config
            .as_ref()
            .and_then(|config| config.get("forkCursor")),
    ))
    .map_err(|error| error.to_string())?;
    Ok((target, identity))
}

/// No caller guards may be held. Invoke on a blocking worker, as provider reads may perform I/O.
pub fn page(
    svc: &ServiceContext,
    tab: &str,
    cut: &HostTranscriptCut,
    target: &HostTranscriptTarget,
    current_floor: i64,
    current_cut: impl Fn() -> Option<HostTranscriptCut>,
    commit_history: impl Fn(&[ChatMsg], &[String], &str) -> Result<HostTranscriptCut, String>,
) -> Result<HostTranscriptPageResult, String> {
    read(
        svc,
        tab,
        cut,
        Some(target),
        current_floor,
        current_cut,
        commit_history,
    )
}

pub fn tail(
    svc: &ServiceContext,
    tab: &str,
    cut: &HostTranscriptCut,
    current_floor: i64,
    current_cut: impl Fn() -> Option<HostTranscriptCut>,
    commit_history: impl Fn(&[ChatMsg], &[String], &str) -> Result<HostTranscriptCut, String>,
) -> Result<HostTranscriptPageResult, String> {
    read(
        svc,
        tab,
        cut,
        None,
        current_floor,
        current_cut,
        commit_history,
    )
}

fn read(
    svc: &ServiceContext,
    tab: &str,
    cut: &HostTranscriptCut,
    target: Option<&HostTranscriptTarget>,
    floor: i64,
    current_cut: impl Fn() -> Option<HostTranscriptCut>,
    commit: impl Fn(&[ChatMsg], &[String], &str) -> Result<HostTranscriptCut, String>,
) -> Result<HostTranscriptPageResult, String> {
    if !matches!(floor, 0 | -1_099_511_627_776) {
        return Err("Unsupported current-visit sequence floor".into());
    }
    let owner = slot(svc, tab);
    let mut adopted = owner.lock();
    let Some(mut authoritative) = current_cut().filter(|now| now.epoch == cut.epoch) else {
        return Ok(unavailable(HostTranscriptUnavailable::EpochChanged));
    };
    let (tab_snapshot, identity) = binding(svc, tab)?;
    if adopted
        .as_ref()
        .is_none_or(|source| source.epoch != cut.epoch)
    {
        *adopted = Some(Source::new(
            tab,
            cut,
            floor,
            identity.clone(),
            &tab_snapshot,
        ));
    }
    let source = adopted.as_mut().expect("visit source adopted");
    if source.identity != identity || source.floor != floor {
        return Ok(changed_scope(&cut.epoch, current_cut().as_ref()));
    }
    let anchor = target.map(|target| match target {
        HostTranscriptTarget::Before { id }
        | HostTranscriptTarget::After { id }
        | HostTranscriptTarget::Around { id } => id.as_str(),
    });
    // Unknown IDs never authorize a scan or an offset into another visit.
    if anchor.is_some_and(|id| !source.positions.contains_key(id)) {
        return Ok(unavailable(if source.cursor.is_some() || source.lost() {
            HostTranscriptUnavailable::HistoryUnavailable
        } else {
            HostTranscriptUnavailable::NotFound
        }));
    }
    let need_older = source.rows.is_empty()
        || matches!(target,
        Some(HostTranscriptTarget::Before { id })
        if source.positions.get(id) == source.rows.first_key_value().map(|(seq, _)| seq));
    if need_older {
        for _ in 0..3 {
            let Some(cursor) = source.cursor.clone() else {
                break;
            };
            let fetched = match cursor.read(svc, tab) {
                Ok(fetched) => fetched,
                Err(_) => return Ok(unavailable(HostTranscriptUnavailable::HistoryUnavailable)),
            };
            let Some(now) = current_cut().filter(|now| now.epoch == cut.epoch) else {
                return Ok(unavailable(HostTranscriptUnavailable::EpochChanged));
            };
            if binding(svc, tab)?.1 != source.identity {
                return Ok(changed_scope(&cut.epoch, current_cut().as_ref()));
            }
            authoritative = now;
            let staged = match source.stage(fetched) {
                Ok(staged) => staged,
                Err(_) => return Ok(unavailable(HostTranscriptUnavailable::HistoryUnavailable)),
            };
            let changed = !staged.upserts.is_empty();
            match source.commit(staged, &commit) {
                Ok(Some(cut)) => authoritative = cut,
                Ok(None) => (),
                Err(_) => return Ok(unavailable(HostTranscriptUnavailable::HistoryUnavailable)),
            }
            if changed || source.cursor.is_none() {
                break;
            }
        }
    }
    let Some(now) = current_cut().filter(|now| now.epoch == cut.epoch) else {
        return Ok(unavailable(HostTranscriptUnavailable::EpochChanged));
    };
    if now.revision < authoritative.revision || binding(svc, tab)?.1 != source.identity {
        return Ok(changed_scope(&cut.epoch, current_cut().as_ref()));
    }
    source.select(target, &now)
}

fn encoded(seq: i64) -> u64 {
    (seq - MIN_SEQUENCE) as u64
}
