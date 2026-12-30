use super::super::{engine, host_transcript};
use crate::service::{tab_chat::host_visits, ServiceContext};
use codeterm_types::{
    agent::chat_types::ChatMsg,
    host_transcript::{
        HostTranscriptCut, HostTranscriptPageResult, HostTranscriptTarget,
        HostTranscriptUnavailable,
    },
};

const CURRENT_FLOOR: i64 = -(1_i64 << 40);

pub fn host_current_cut(svc: &ServiceContext, tab: &str) -> Option<HostTranscriptCut> {
    let session = super::pages::host_session(svc, tab).ok()?;
    engine::validate_binding(svc, &session).ok()?;
    let cache = session.cache.lock();
    Some(HostTranscriptCut {
        epoch: cache.counting_epoch().into(),
        revision: cache.revision(),
    })
}

fn commit_history(
    svc: &ServiceContext,
    tab: &str,
    expected_epoch: &str,
    rows: &[ChatMsg],
    removals: &[String],
) -> Result<HostTranscriptCut, String> {
    let session = super::pages::host_session(svc, tab)?;
    engine::validate_binding(svc, &session).map_err(|error| error.to_string())?;
    let context = session.context.lock().clone();
    let account = session.account_id();
    let mux = svc.mux.read();
    let target = mux.get_tab(tab).ok_or("History tab has closed")?;
    if target.agent_type.as_deref() != Some(session.provider.as_str())
        || target.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
        || context
            .thread_id
            .as_deref()
            .is_some_and(|thread| target.agent_session_id.as_deref() != Some(thread))
        || crate::service::provider_accounts::selected_account(target) != account
    {
        return Err("History owner binding changed".into());
    }
    let mut cache = session.cache.lock();
    if cache.counting_epoch() != expected_epoch {
        return Err("History owner epoch changed".into());
    }
    cache.publish_history_changes(rows, removals, host_visits::MIN_SEQUENCE..CURRENT_FLOOR)?;
    drop(cache);
    drop(mux);
    host_transcript::publish_retained(&session);
    host_current_cut(svc, tab)
        .filter(|cut| cut.epoch == expected_epoch)
        .ok_or_else(|| "History owner changed during publication".into())
}

pub fn host_visit_page(
    svc: &ServiceContext,
    tab: &str,
    cut: &HostTranscriptCut,
    target: &HostTranscriptTarget,
) -> Result<HostTranscriptPageResult, String> {
    svc.require_public_transcript_tab(tab)?;
    if host_current_cut(svc, tab).is_none_or(|current| current.epoch != cut.epoch) {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged,
        });
    }
    host_visits::page(
        svc,
        tab,
        cut,
        target,
        CURRENT_FLOOR,
        || host_current_cut(svc, tab),
        |rows, removals, epoch| commit_history(svc, tab, epoch, rows, removals),
    )
}

pub fn host_visit_tail(
    svc: &ServiceContext,
    tab: &str,
    cut: &HostTranscriptCut,
) -> Result<HostTranscriptPageResult, String> {
    svc.require_public_transcript_tab(tab)?;
    host_visits::tail(
        svc,
        tab,
        cut,
        CURRENT_FLOOR,
        || host_current_cut(svc, tab),
        |rows, removals, epoch| commit_history(svc, tab, epoch, rows, removals),
    )
}
