use crate::agent::{chat_types::SessionDelta, provider::AgentProvider};
use std::path::Path;

pub struct PtyPage {
    pub messages: Vec<crate::agent::chat_types::RichMessage>,
    pub start: u64,
    pub end: u64,
}

pub fn pty_page(provider: &dyn AgentProvider, path: &Path, before: u64) -> Result<PtyPage, String> {
    if before == 0 {
        return Ok(PtyPage {
            messages: Vec::new(),
            start: 0,
            end: 0,
        });
    }
    const CAP: u64 = 8 * 1024 * 1024;
    let mut budget = super::resume::RESUME_PAGE_BYTES;
    let mut desired = None;
    let mut previous = None;
    loop {
        let page = codeterm_plugin::jsonl_window::compact::page_before_excluding_encoded(
            path, before, budget, CAP,
        )
        .map_err(|error| error.to_string())?;
        let desired = *desired.get_or_insert(page.start);
        let mut delta = if let Some(source) = provider.record_source("sessionTranscript") {
            let (bytes, start) =
                codeterm_plugin::jsonl_window::read_range(path, page.start, page.end)
                    .map_err(|error| error.to_string())?;
            let mut window = codeterm_plugin::jsonl_window::records::parse_records_with_limit(
                &bytes, start, source, None, CAP,
            );
            window.meta.source_key = Some(path.to_string_lossy().into_owned());
            if let Some(error) = &window.projection_error {
                return Err(error.clone());
            }
            provider.parse_session_records(&window)?
        } else {
            try_delta(
                provider,
                path,
                page.start,
                page.end.saturating_sub(page.start),
            )?
            .ok_or("Provider transcript page is unavailable")?
        };
        for message in &mut delta.messages {
            super::enrich_interactive(message, provider);
        }
        if delta.new_offset != page.end {
            return Err("Provider transcript page did not end at its complete-record cut".into());
        }
        let start = delta
            .messages
            .iter()
            .filter_map(|message| {
                let start = message.record_start.filter(|start| *start <= desired)?;
                let rows = super::rich_to_chat_msgs_at(message, super::RowOrigin::at(start, 0));
                super::host_page_edge::turn_start(&rows, rows.len().saturating_sub(1))
                    .map(|_| start)
            })
            .max();
        if let Some(start) = start {
            delta
                .messages
                .retain(|message| message.record_start.is_some_and(|offset| offset >= start));
            return Ok(PtyPage {
                messages: delta.messages,
                start,
                end: page.end,
            });
        }
        if page.start == 0 || budget == CAP || previous == Some(page.start) {
            return Ok(PtyPage {
                messages: delta.messages,
                start: page.start,
                end: page.end,
            });
        }
        previous = Some(page.start);
        budget = budget.saturating_mul(2).min(CAP);
    }
}

pub fn delta(
    provider: &dyn AgentProvider,
    path: &Path,
    from: u64,
    budget: u64,
) -> Option<SessionDelta> {
    try_delta(provider, path, from, budget).ok().flatten()
}

pub fn try_delta(
    provider: &dyn AgentProvider,
    path: &Path,
    from: u64,
    budget: u64,
) -> Result<Option<SessionDelta>, String> {
    if budget == 0 {
        return Ok(None);
    }
    let Some(source) = provider.record_source("sessionTranscript") else {
        return provider
            .parse_session_delta_bounded(path, from, budget)
            .map(Some)
            .ok_or_else(|| "Could not read session transcript".to_owned());
    };
    let window =
        codeterm_plugin::jsonl_window::records::read_records(path, from, budget, source, None)
            .map_err(|error| error.to_string())?;
    provider.parse_session_records(&window).map(Some)
}

pub fn stored_window(
    provider: &dyn AgentProvider,
    session: &str,
    path: &Path,
    before: Option<u64>,
    budget: u64,
) -> Result<codeterm_plugin::jsonl_window::records::RecordWindow, String> {
    stored_window_with_limit(provider, session, path, before, budget, budget)
}

pub fn stored_window_with_limit(
    provider: &dyn AgentProvider,
    session: &str,
    path: &Path,
    before: Option<u64>,
    budget: u64,
    record_limit: u64,
) -> Result<codeterm_plugin::jsonl_window::records::RecordWindow, String> {
    let source = provider
        .record_source("storedHistory")
        .ok_or("Stored record source is undeclared")?;
    let total = std::fs::metadata(path)
        .map_err(|error| error.to_string())?
        .len();
    let page = codeterm_plugin::jsonl_window::page_before(
        path,
        before.unwrap_or(total).min(total),
        budget,
    )
    .map_err(|error| error.to_string())?;
    if page.end > 0 && page.start >= page.end {
        return Err("Stored history record exceeds backward scan limit".into());
    }
    let (bytes, start) = codeterm_plugin::jsonl_window::read_range(path, page.start, page.end)
        .map_err(|error| error.to_string())?;
    let mut window = codeterm_plugin::jsonl_window::records::parse_compacted_records_with_limit(
        &bytes,
        start,
        source,
        Some(session),
        record_limit,
    );
    window.meta.source_key = Some(path.to_string_lossy().into_owned());
    if let Some(reason) = &window.projection_error {
        return Err(reason.clone());
    }
    Ok(window)
}

pub fn parse_stored_compacted_page(
    provider: &dyn AgentProvider,
    session: &str,
    path: &Path,
    page: &codeterm_plugin::jsonl_window::compact::CompactedPage,
    record_limit: u64,
) -> Result<codeterm_plugin::jsonl_window::records::RecordWindow, String> {
    let source = provider
        .record_source("storedHistory")
        .ok_or("Stored record source is undeclared")?;
    let mut window = codeterm_plugin::jsonl_window::records::parse_compacted_page(
        page,
        source,
        Some(session),
        record_limit,
    );
    window.meta.source_key = Some(path.to_string_lossy().into_owned());
    if let Some(reason) = &window.projection_error {
        return Err(reason.clone());
    }
    Ok(window)
}

pub fn stored_range(
    provider: &dyn AgentProvider,
    session: &str,
    path: &Path,
    from: u64,
    until: u64,
    record_limit: u64,
) -> Result<codeterm_plugin::jsonl_window::records::RecordWindow, String> {
    let source = provider
        .record_source("storedHistory")
        .ok_or("Stored record source is undeclared")?;
    let (bytes, start) = codeterm_plugin::jsonl_window::read_range(path, from, until)
        .map_err(|error| error.to_string())?;
    let mut window = codeterm_plugin::jsonl_window::records::parse_compacted_records_with_limit(
        &bytes,
        start,
        source,
        Some(session),
        record_limit,
    );
    window.meta.source_key = Some(path.to_string_lossy().into_owned());
    if let Some(reason) = &window.projection_error {
        return Err(reason.clone());
    }
    Ok(window)
}
