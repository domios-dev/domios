use crate::multiplexer::types::{ContextEpochArchive, ContextEpochTransport};
use crate::service::ServiceContext;
use codeterm_types::agent::delivery::SourceRecord;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::service::tab_chat) enum RetainedVisitKind {
    Complete,
    Truncated,
}

pub(in crate::service::tab_chat) fn retained_visit_kind(
    archive: &ContextEpochArchive,
) -> Option<RetainedVisitKind> {
    if archive.transport != ContextEpochTransport::ChatBackend {
        return None;
    }
    let identity = archive.visit.as_ref()?.source_identity.as_deref()?;
    if let Some(thread) = identity.strip_prefix("retained:") {
        (thread == archive.session_id.as_str()).then_some(RetainedVisitKind::Complete)
    } else if let Some(thread) = identity.strip_prefix("retained-truncated:") {
        (thread == archive.session_id.as_str()).then_some(RetainedVisitKind::Truncated)
    } else {
        None
    }
}

pub(in crate::service::tab_chat) fn is_retained_visit(archive: &ContextEpochArchive) -> bool {
    retained_visit_kind(archive).is_some()
}

pub(in crate::service::tab_chat) fn is_truncated_retained_visit(
    archive: &ContextEpochArchive,
) -> bool {
    retained_visit_kind(archive) == Some(RetainedVisitKind::Truncated)
}

pub fn retained_visit_identity(session_id: &str, truncated: bool) -> String {
    if truncated {
        format!("retained-truncated:{session_id}")
    } else {
        format!("retained:{session_id}")
    }
}

pub fn uses_fallback_mirror_visit(
    svc: &ServiceContext,
    provider: &str,
    transport: ContextEpochTransport,
) -> bool {
    transport == ContextEpochTransport::ChatBackend
        && svc
            .agent_registry
            .with_provider(provider, |adapter| adapter.agent_runtime())
            .flatten()
            .is_some_and(|capability| {
                crate::service::agent_runtime::transcript::uses_fallback_mirror(&capability)
            })
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn verify_jsonl_digest(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
    record: &SourceRecord,
    expected_digest: Option<&String>,
) -> Result<(), String> {
    let expected = expected_digest
        .filter(|digest| !digest.is_empty())
        .ok_or("History visit record fingerprint is unavailable")?;
    let actual = super::super::session_record_digest(
        svc,
        &archive.provider,
        &archive.cwd,
        &archive.session_id,
        record,
    )?;
    if actual.as_ref() != Some(expected) {
        return Err("History visit record changed".into());
    }
    Ok(())
}

pub(in crate::service::tab_chat) fn validate_visit_records(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
) -> Result<ContextEpochArchive, String> {
    let Some(visit) = &archive.visit else {
        return Ok(archive.clone());
    };
    let expected_identity = visit
        .source_identity
        .as_ref()
        .ok_or("History visit transcript identity is unavailable")?;
    if let Some(thread) = expected_identity.strip_prefix("structured:") {
        if thread != archive.session_id.as_str()
            || !matches!(
                visit.end_at.as_ref(),
                Some(SourceRecord::Structured { thread_id, .. }) if thread_id.as_str() == thread
            )
        {
            return Err("History visit session identity changed".into());
        }
        if matches!(visit.start_after.as_ref(), Some(SourceRecord::Structured { thread_id, .. }) if thread_id != thread)
            || (matches!(
                visit.start_after.as_ref(),
                Some(SourceRecord::Structured { .. })
            ) && visit.start_digest.is_some())
        {
            return Err("History visit session identity changed".into());
        }
        let mut validated = archive.clone();
        if let Some(record @ SourceRecord::Jsonl { incarnation, .. }) = visit.start_after.as_ref() {
            let identity = super::super::session_file_identity(
                svc,
                &archive.provider,
                &archive.cwd,
                &archive.session_id,
            )?;
            if incarnation != identity.as_str() && !is_sha256_hex(incarnation) {
                return Err("History visit transcript identity changed".into());
            }
            verify_jsonl_digest(svc, archive, record, visit.start_digest.as_ref())?;
            if let Some(SourceRecord::Jsonl { incarnation, .. }) = validated
                .visit
                .as_mut()
                .and_then(|visit| visit.start_after.as_mut())
            {
                *incarnation = identity.into_string();
            }
        }
        return Ok(validated);
    }
    if let Some(thread) = expected_identity
        .strip_prefix("retained:")
        .or_else(|| expected_identity.strip_prefix("retained-truncated:"))
    {
        if thread != archive.session_id.as_str()
            || archive.transport != ContextEpochTransport::ChatBackend
            || visit.end_at.is_some()
            || visit.start_after.is_some()
            || visit.end_offset.is_some()
        {
            return Err("History visit session identity changed".into());
        }
        return Ok(archive.clone());
    }
    let current_identity = super::super::session_file_identity(
        svc,
        &archive.provider,
        &archive.cwd,
        &archive.session_id,
    )?;
    if expected_identity == current_identity.as_str() {
        match visit.end_at.as_ref() {
            Some(record @ SourceRecord::Jsonl { incarnation, .. }) => {
                if incarnation != current_identity.as_str() {
                    return Err("History visit transcript identity changed".into());
                }
                verify_jsonl_digest(svc, archive, record, visit.end_digest.as_ref())?;
            }
            Some(SourceRecord::Structured { .. }) => {
                return Err("History visit session identity changed".into())
            }
            None => {}
        }
        match visit.start_after.as_ref() {
            Some(record @ SourceRecord::Jsonl { incarnation, .. }) => {
                if incarnation != current_identity.as_str() && !is_sha256_hex(incarnation) {
                    return Err("History visit transcript identity changed".into());
                }
                verify_jsonl_digest(svc, archive, record, visit.start_digest.as_ref())?;
            }
            Some(SourceRecord::Structured { thread_id, .. })
                if thread_id == &archive.session_id && visit.start_digest.is_none() => {}
            Some(SourceRecord::Structured { .. }) => {
                return Err("History visit session identity changed".into())
            }
            None => {}
        }
    } else {
        // 1.25.0 persisted boot-salted SHA-256 ids; accept only when exact record digests prove the same file.
        if !is_sha256_hex(expected_identity) {
            return Err("History visit transcript identity changed".into());
        }
        let Some(
            end_record @ SourceRecord::Jsonl {
                incarnation,
                record_start: end_start,
                record_row: _,
            },
        ) = visit.end_at.as_ref()
        else {
            return Err("History visit transcript identity changed".into());
        };
        if incarnation != expected_identity {
            return Err("History visit transcript identity changed".into());
        }
        verify_jsonl_digest(svc, archive, end_record, visit.end_digest.as_ref())?;
        // None means offset 0 (no recorded start); a recorded start always requires its matching digest.
        match (visit.start_after.as_ref(), visit.start_digest.as_ref()) {
            (
                Some(
                    start_record @ SourceRecord::Jsonl {
                        incarnation: start_inc,
                        record_start,
                        record_row: _,
                    },
                ),
                Some(start_digest),
            ) => {
                if !is_sha256_hex(start_inc) || *record_start > *end_start {
                    return Err("History visit transcript identity changed".into());
                }
                verify_jsonl_digest(svc, archive, start_record, Some(start_digest))?;
            }
            (Some(SourceRecord::Jsonl { .. }), None) => {
                return Err("History visit record fingerprint is unavailable".into());
            }
            (Some(SourceRecord::Structured { thread_id, .. }), None)
                if thread_id == &archive.session_id => {}
            (Some(SourceRecord::Structured { .. }), _) => {
                return Err("History visit session identity changed".into())
            }
            (None, Some(_)) => {
                return Err("History visit transcript identity changed".into());
            }
            (None, None) => {}
        }
    }
    let mut validated = archive.clone();
    if let Some(visit) = validated.visit.as_mut() {
        visit.source_identity = Some(current_identity.as_str().to_owned());
        if let Some(SourceRecord::Jsonl { incarnation, .. }) = visit.start_after.as_mut() {
            *incarnation = current_identity.as_str().to_owned();
        }
        if let Some(SourceRecord::Jsonl { incarnation, .. }) = visit.end_at.as_mut() {
            *incarnation = current_identity.as_str().to_owned();
        }
    }
    Ok(validated)
}
