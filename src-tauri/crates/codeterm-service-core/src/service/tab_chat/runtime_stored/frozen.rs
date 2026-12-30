use super::*;
use crate::service::tab_chat::registry::{JsonlSource, SourceIncarnation, SourceObservation};
use std::{path::PathBuf, sync::Arc};

pub(crate) struct Source {
    pub path: PathBuf,
    pub start: u64,
    pub end: u64,
    pub session: String,
    owner: Arc<JsonlSource>,
    incarnation: SourceIncarnation,
}

pub(crate) struct Page {
    pub rows: Vec<ChatMsg>,
    pub start: u64,
    pub end: u64,
}

pub(crate) fn open(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &dyn AgentProvider,
    cwd: &str,
    session: &str,
) -> Result<Option<(Source, Page)>, String> {
    let tab = svc
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or("Transcript tab has closed")?;
    let environment = store_environment(svc, &tab, provider.id());
    let path = codeterm_plugin::provider_account::with_context(None, || {
        codeterm_plugin::provider_account::with_store_environment(environment, || {
            provider.session_file_path_checked(cwd, session)
        })
    })?;
    let Some(path) = path.filter(|path| path.is_file()) else {
        return Ok(None);
    };
    let owner = svc.chat_registry.jsonl_source(tab_id);
    let SourceObservation::Present {
        incarnation: Some(incarnation),
        ..
    } = owner.observe(session, &path, None, 0)
    else {
        return Err("Provider prefix source incarnation is unavailable".into());
    };
    let stored = read_stored_window_at_path(provider, &path, session, None, INITIAL_WINDOW_BYTES)?;
    let lower = super::super::session_segments::current_visit_boundary(svc, &tab)?;
    let start = lower.map_or(0, |cut| match cut.after {
        Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { record_start, .. }) => {
            record_start
        }
        _ => cut.end_offset.unwrap_or(0),
    });
    if start > stored.end {
        return Err("Provider visit starts beyond its frozen source cut".into());
    }
    let source = Source {
        path,
        start,
        end: stored.end,
        session: session.into(),
        owner,
        incarnation,
    };
    source.validate()?;
    let page = if stored.start < source.start {
        source.range(provider, source.start, stored.end)?
    } else {
        Page {
            rows: stored.messages,
            start: stored.start,
            end: stored.end,
        }
    };
    Ok(Some((source, page)))
}

impl Source {
    pub fn validate(&self) -> Result<(), String> {
        if std::fs::metadata(&self.path)
            .map_err(|error| error.to_string())?
            .len()
            < self.end
        {
            return Err("Frozen provider prefix was replaced".into());
        }
        match self
            .owner
            .observe(&self.session, &self.path, Some(&self.incarnation), self.end)
        {
            SourceObservation::Present {
                incarnation: Some(current),
                restart: false,
            } if current == self.incarnation => Ok(()),
            _ => Err("Frozen provider prefix source changed".into()),
        }
    }

    pub fn before(&self, provider: &dyn AgentProvider, before: u64) -> Result<Page, String> {
        self.validate()?;
        let stored = read_stored_window_at_path(
            provider,
            &self.path,
            &self.session,
            Some(before.min(self.end)),
            BACKFILL_WINDOW_BYTES,
        )?;
        self.validate()?;
        if stored.start < self.start {
            return self.range(provider, self.start, stored.end);
        }
        Ok(Page {
            rows: stored.messages,
            start: stored.start,
            end: stored.end,
        })
    }

    pub fn range(
        &self,
        provider: &dyn AgentProvider,
        start: u64,
        end: u64,
    ) -> Result<Page, String> {
        if start < self.start
            || start > end
            || end > self.end
            || end.saturating_sub(start) > WINDOW_BYTES
        {
            return Err("Frozen provider page is outside its source cut".into());
        }
        self.validate()?;
        let started = std::time::Instant::now();
        let input = if provider.record_source("storedHistory").is_some() {
            StoredInput::Records(super::super::jsonl_kernel::stored_range(
                provider,
                &self.session,
                &self.path,
                start,
                end,
                WINDOW_BYTES,
            )?)
        } else {
            let (records, from, until) = read_range_text(&self.path, start, end)?;
            StoredInput::Text(records, from, until)
        };
        let stored = project_stored_input(
            provider,
            &self.session,
            input,
            started,
            started.elapsed().as_micros(),
        )?;
        self.validate()?;
        if stored.start != start || stored.end != end {
            return Err("Frozen provider page no longer covers its complete records".into());
        }
        Ok(Page {
            rows: stored.messages,
            start,
            end,
        })
    }
}
