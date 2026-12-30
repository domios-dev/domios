use super::*;
use crate::service::tab_chat::host_reader::admission::{self, Admission, ProjectionPermit};
use crate::service::tab_chat::registry::{JsonlSource, SourceIncarnation, SourceObservation};
use std::{path::PathBuf, sync::Arc};

const RECORD_BYTES: u64 = codeterm_plugin::jsonl_window::MAX_RECORD_BYTES;

fn read_page(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    before: Option<u64>,
    budget: u64,
    permit: &mut ProjectionPermit,
) -> Result<StoredWindow, String> {
    let end = before.unwrap_or(
        std::fs::metadata(path)
            .map_err(|error| error.to_string())?
            .len(),
    );
    let page = codeterm_plugin::jsonl_window::page_before(path, end, budget)
        .map_err(|error| error.to_string())?;
    if page.end > 0 && page.start >= page.end {
        return Err("Frozen provider record exceeds the complete-record limit".into());
    }
    project_range(provider, path, session, page.start, page.end, permit)
}

fn project_range(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    start: u64,
    end: u64,
    permit: &mut ProjectionPermit,
) -> Result<StoredWindow, String> {
    if end.saturating_sub(start) > RECORD_BYTES {
        return Err("Frozen provider page exceeds the complete-record limit".into());
    }
    permit.reserve(end.saturating_sub(start))?;
    let started = std::time::Instant::now();
    let input = if let Some(source) = provider.record_source("storedHistory") {
        let (bytes, from) = codeterm_plugin::jsonl_window::read_range(path, start, end)
            .map_err(|error| error.to_string())?;
        let mut window = codeterm_plugin::jsonl_window::records::parse_records_with_limit(
            &bytes,
            from,
            source,
            Some(session),
            RECORD_BYTES,
        );
        window.meta.source_key = Some(path.to_string_lossy().into_owned());
        if let Some(error) = &window.projection_error {
            return Err(error.clone());
        }
        StoredInput::Records(window)
    } else {
        let (records, from, until) = read_range_text(path, start, end)?;
        StoredInput::Text(records, from, until)
    };
    let mut stored = project_stored_input(
        provider,
        session,
        input,
        started,
        started.elapsed().as_micros(),
    )?;
    super::super::host_page_edge::project_accepted_rows(&mut stored.messages)?;
    if stored.start != start || stored.end != end {
        return Err("Frozen provider page no longer covers its complete records".into());
    }
    Ok(stored)
}

pub(crate) struct Source {
    pub path: PathBuf,
    pub start: u64,
    pub end: u64,
    pub session: String,
    owner: Arc<JsonlSource>,
    incarnation: SourceIncarnation,
    admission: Arc<Admission>,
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
    let admission = admission::for_service(svc);
    let mut permit =
        admission.try_projection(codeterm_plugin::jsonl_window::SCAN_BUF_BYTES as u64)?;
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
    let stored = read_page(
        provider,
        &path,
        session,
        None,
        INITIAL_WINDOW_BYTES,
        &mut permit,
    )?;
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
        admission,
    };
    source.validate()?;
    let page = if stored.start < source.start {
        source.range_admitted(provider, source.start, stored.end, &mut permit)?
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
        let mut permit = self
            .admission
            .try_projection(codeterm_plugin::jsonl_window::SCAN_BUF_BYTES as u64)?;
        self.validate()?;
        let stored = read_page(
            provider,
            &self.path,
            &self.session,
            Some(before.min(self.end)),
            BACKFILL_WINDOW_BYTES,
            &mut permit,
        )?;
        self.validate()?;
        if stored.start < self.start {
            return self.range_admitted(provider, self.start, stored.end, &mut permit);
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
        let mut permit = self
            .admission
            .try_projection(codeterm_plugin::jsonl_window::SCAN_BUF_BYTES as u64)?;
        self.range_admitted(provider, start, end, &mut permit)
    }

    fn range_admitted(
        &self,
        provider: &dyn AgentProvider,
        start: u64,
        end: u64,
        permit: &mut ProjectionPermit,
    ) -> Result<Page, String> {
        if start < self.start
            || start > end
            || end > self.end
            || end.saturating_sub(start) > RECORD_BYTES
        {
            return Err("Frozen provider page is outside its source cut".into());
        }
        self.validate()?;
        let stored = project_range(provider, &self.path, &self.session, start, end, permit)?;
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
