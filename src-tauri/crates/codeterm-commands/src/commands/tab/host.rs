use super::*;
use codeterm_service_core::service::tab_chat::{host_reader, snapshot_source};
use codeterm_types::host_transcript::{
    HostTranscriptCut, HostTranscriptPageResult, HostTranscriptRead, HostTranscriptTarget,
};

pub fn chat_start_host_core(
    svc: &ServiceState,
    tab: String,
    lease: String,
    known: Option<HostTranscriptCut>,
    follow: bool,
) -> Result<ChatStartResult, String> {
    let before = svc
        .mux
        .read()
        .get_tab(&tab)
        .cloned()
        .ok_or("Tab has closed")?;
    let transcript = host_reader::read(svc, &tab, &lease, follow, known.as_ref())?;
    let (kind, start, end) = match &transcript {
        HostTranscriptRead::Page { page } => (ChatStartKind::Snapshot, page.start, page.end),
        HostTranscriptRead::Changes { changes, .. } => (
            if changes.is_empty() {
                ChatStartKind::Unchanged
            } else {
                ChatStartKind::Delta
            },
            0,
            0,
        ),
        HostTranscriptRead::Unavailable { .. } => (ChatStartKind::Snapshot, 0, 0),
    };
    let target = svc
        .mux
        .read()
        .get_tab(&tab)
        .cloned()
        .ok_or("Tab has closed")?;
    if !same_target(&before, &target) {
        return Err("Transcript binding changed before attachment acknowledgement".into());
    }
    let session =
        snapshot_source::effective_tab_provider_session(&target).map(|(_, session)| session);
    Ok(ChatStartResult {
        transcript: Some(transcript),
        kind,
        file_length: None,
        text: String::new(),
        offset_kind: ChatOffsetKind::Items,
        start_offset: start,
        offset: end,
        pending: session.is_none(),
        source_missing: false,
        messages: None,
        archived_messages: None,
        cursor: None,
        source_session_id: session,
        session_binding_nonce: target.session_binding_nonce,
        subscription_id: Some(lease),
    })
}

#[derive(serde::Serialize)]
pub struct HostPageReply {
    pub transcript: HostTranscriptPageResult,
    pub pending: bool,
}

pub fn chat_page_core(
    svc: &ServiceState,
    tab: String,
    epoch: String,
    target: HostTranscriptTarget,
) -> Result<HostPageReply, String> {
    let before = svc
        .mux
        .read()
        .get_tab(&tab)
        .cloned()
        .ok_or("Tab has closed")?;
    let transcript = host_reader::page(svc, &tab, &epoch, &target)?;
    let after = svc
        .mux
        .read()
        .get_tab(&tab)
        .cloned()
        .ok_or("Tab has closed")?;
    if !same_target(&before, &after) {
        return Err("Transcript binding changed before page acknowledgement".into());
    }
    Ok(HostPageReply {
        transcript,
        pending: snapshot_source::effective_tab_provider_session(&after).is_none(),
    })
}

pub fn chat_resume_host_core(
    svc: &ServiceState,
    tab: &str,
    lease: Option<&str>,
    known: Option<&HostTranscriptCut>,
) -> Result<codeterm_service_core::service::tab_chat::resume::ChatResumeResult, String> {
    let before = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Tab has closed")?;
    let transcript = host_reader::read(svc, tab, lease.unwrap_or(""), lease.is_some(), known)?;
    let after = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Tab has closed")?;
    if !same_target(&before, &after) {
        return Err("Transcript binding changed before resume acknowledgement".into());
    }
    Ok(
        codeterm_service_core::service::tab_chat::resume::ChatResumeResult::HostTranscript {
            transcript,
            pending: snapshot_source::effective_tab_provider_session(&before).is_none(),
        },
    )
}

fn same_target(
    before: &codeterm_service_core::multiplexer::types::Tab,
    after: &codeterm_service_core::multiplexer::types::Tab,
) -> bool {
    codeterm_service_core::service::messenger::switch_handoff::same_binding(before, after)
        && before.restorable_launch.session_store == after.restorable_launch.session_store
        && codeterm_service_core::service::agent_runtime::launch_profile::of_tab(before)
            == codeterm_service_core::service::agent_runtime::launch_profile::of_tab(after)
}

pub fn chat_backfill_host_core(
    svc: &ServiceState,
    tab: String,
    before: u64,
) -> Result<ChatBackfillResult, String> {
    let read = host_reader::read(svc, &tab, "", false, None)?;
    if matches!(read, HostTranscriptRead::Unavailable { .. }) {
        return backfill_reply(svc, &tab, read);
    }
    let HostTranscriptRead::Page { page: initial } = read else {
        return Err("Transcript read did not return its owning page".into());
    };
    if initial.start != before {
        return Err("History cursor no longer names the owning page; attach again".into());
    }
    let page = if let Some(first) = initial.rows.first() {
        match host_reader::page(
            svc,
            &tab,
            &initial.epoch,
            &HostTranscriptTarget::Before {
                id: first.id.clone(),
            },
        )? {
            HostTranscriptPageResult::Page { page } => page,
            HostTranscriptPageResult::SourceUnavailable { reason, detail } => {
                return backfill_reply(
                    svc,
                    &tab,
                    HostTranscriptRead::Unavailable { reason, detail },
                );
            }
            HostTranscriptPageResult::Unavailable { .. } => {
                return Err("Transcript history is unavailable for this source cut".into())
            }
        }
    } else {
        initial
    };
    backfill_reply(svc, &tab, HostTranscriptRead::Page { page })
}

fn backfill_reply(
    svc: &ServiceState,
    tab: &str,
    transcript: HostTranscriptRead,
) -> Result<ChatBackfillResult, String> {
    let target = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Tab has closed")?;
    let (start, end, older_lost) = match &transcript {
        HostTranscriptRead::Page { page } => (
            page.start,
            page.end,
            page.older == codeterm_types::host_transcript::HostTranscriptOlder::Lost,
        ),
        _ => (0, 0, false),
    };
    Ok(ChatBackfillResult {
        transcript: Some(transcript),
        text: String::new(),
        offset_kind: ChatOffsetKind::Items,
        start_offset: start,
        end_offset: end,
        messages: Vec::new(),
        source_session_id: snapshot_source::effective_tab_provider_session(&target)
            .map(|(_, session)| session),
        session_binding_nonce: target.session_binding_nonce,
        older_lost,
    })
}

#[cfg(test)]
mod tests;
