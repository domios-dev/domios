//! Incremental effective-byte backward scan for file-backed stored history,
//! bounded by a process-wide priority concurrency gate.
//!
//! Inline encoded blobs (`> 32 KiB`) are compacted at the byte level while
//! scanning backwards, so page budgets reflect real conversation weight rather
//! than raw picture bytes while disk scan work, peak RAM, and concurrent cold
//! restores across many tabs stay strictly bounded.

use std::fs::File;
use std::path::Path;
use std::sync::LazyLock;

use codeterm_plugin::jsonl_window::compact::{read_compacted_page_before_file, CompactedPage};
use parking_lot::{Condvar, Mutex};

use super::{
    page_has_conversation, project_stored_input, read_stored_window_at_path, StoredHistoryFailure,
    StoredInput, StoredWindow, SOURCE_END, WINDOW_BYTES,
};
use crate::{agent::provider::AgentProvider, service::ServiceContext};

/// Maximum raw disk bytes scanned on one initial open when skipping large inline pictures.
pub(super) const MAX_INITIAL_RAW_SCAN_BYTES: u64 = 12 * 1024 * 1024;
/// Maximum raw disk bytes scanned on one backfill request when skipping large inline pictures.
pub(super) const MAX_BACKFILL_RAW_SCAN_BYTES: u64 = 6 * 1024 * 1024;
/// Total process-wide concurrent cold tail/backfill scans across all tabs.
const MAX_CONCURRENT_TAIL_SCANS: usize = 4;
/// Background restores use at most 3 of the 4 slots so an active tab never waits behind them.
const MAX_CONCURRENT_BACKGROUND_SCANS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ScanPriority {
    Active,
    Background,
}

struct GateState {
    in_flight: usize,
    active_waiters: usize,
    #[cfg(test)]
    background_waiters: usize,
}

pub(super) struct TailScanGate {
    total_limit: usize,
    background_limit: usize,
    state: Mutex<GateState>,
    changed: Condvar,
}

pub(super) struct TailScanPermit<'a> {
    gate: &'a TailScanGate,
}

impl Drop for TailScanPermit<'_> {
    fn drop(&mut self) {
        let mut state = self.gate.state.lock();
        state.in_flight = state.in_flight.saturating_sub(1);
        self.gate.changed.notify_all();
    }
}

impl TailScanGate {
    pub(super) const fn new(total_limit: usize, background_limit: usize) -> Self {
        Self {
            total_limit,
            background_limit,
            state: Mutex::new(GateState {
                in_flight: 0,
                active_waiters: 0,
                #[cfg(test)]
                background_waiters: 0,
            }),
            changed: Condvar::new(),
        }
    }

    pub(super) fn acquire(&self, priority: ScanPriority) -> TailScanPermit<'_> {
        let mut state = self.state.lock();
        match priority {
            ScanPriority::Active => {
                state.active_waiters += 1;
                while state.in_flight >= self.total_limit {
                    self.changed.wait(&mut state);
                }
                state.active_waiters -= 1;
                state.in_flight += 1;
            }
            ScanPriority::Background => {
                #[cfg(test)]
                {
                    state.background_waiters += 1;
                    self.changed.notify_all();
                }
                while state.in_flight >= self.background_limit || state.active_waiters > 0 {
                    self.changed.wait(&mut state);
                }
                #[cfg(test)]
                {
                    state.background_waiters -= 1;
                }
                state.in_flight += 1;
            }
        }
        TailScanPermit { gate: self }
    }

    #[cfg(test)]
    pub(super) fn in_flight(&self) -> usize {
        self.state.lock().in_flight
    }

    #[cfg(test)]
    pub(super) fn try_acquire(&self, priority: ScanPriority) -> Option<TailScanPermit<'_>> {
        let mut state = self.state.lock();
        let can_enter = match priority {
            ScanPriority::Active => state.in_flight < self.total_limit,
            ScanPriority::Background => {
                state.in_flight < self.background_limit && state.active_waiters == 0
            }
        };
        if !can_enter {
            return None;
        }
        state.in_flight += 1;
        Some(TailScanPermit { gate: self })
    }

    #[cfg(test)]
    pub(super) fn wait_for_background_waiters(&self, min_waiters: usize) {
        let mut state = self.state.lock();
        while state.background_waiters < min_waiters {
            self.changed.wait(&mut state);
        }
    }
}

static COLD_TAIL_SCAN_GATE: LazyLock<TailScanGate> =
    LazyLock::new(|| TailScanGate::new(MAX_CONCURRENT_TAIL_SCANS, MAX_CONCURRENT_BACKGROUND_SCANS));

pub(super) fn tab_scan_priority(svc: &ServiceContext, tab_id: &str) -> ScanPriority {
    let active = svc
        .mux
        .read()
        .get_active_workspace()
        .and_then(|ws| ws.active_tab_id.as_deref())
        == Some(tab_id);
    if active {
        ScanPriority::Active
    } else {
        ScanPriority::Background
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn read_stored_window_adaptive(
    provider: &dyn AgentProvider,
    cwd: &str,
    session: &str,
    before: Option<u64>,
    live_session_may_be_unmaterialized: bool,
    budgets: &[u64],
    min_rows: usize,
    priority: ScanPriority,
) -> Result<Option<StoredWindow>, String> {
    // An offset inside the source came from a page already read from it, so its head is not read again.
    let continues = before.is_some_and(|offset| offset < SOURCE_END);
    if !provider
        .agent_runtime()
        .is_some_and(|capability| capability.stored_history)
        || !(continues || provider.runtime_stored_history_available(cwd, session))
    {
        return Ok(None);
    }
    let path = provider
        .session_file_path_checked(cwd, session)
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
        .ok_or_else(|| {
            StoredHistoryFailure::Missing.error("Provider has no recorded runtime session")
        })?;
    if !path
        .try_exists()
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
    {
        return if live_session_may_be_unmaterialized {
            Ok(None)
        } else {
            Err(StoredHistoryFailure::Missing.error(format!(
                "Stored runtime history is unavailable for session {session}"
            )))
        };
    }
    Ok(Some(read_stored_tail_at_path_with_priority(
        provider,
        path.as_path(),
        session,
        budgets,
        before,
        min_rows,
        priority,
    )?))
}

pub(super) fn read_stored_tail_at_path_with_priority(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    budgets: &[u64],
    before: Option<u64>,
    min_rows: usize,
    priority: ScanPriority,
) -> Result<StoredWindow, String> {
    let _permit = COLD_TAIL_SCAN_GATE.acquire(priority);

    if provider.record_source("storedHistory").is_none() {
        let mut last = None;
        for &budget in budgets {
            let window = read_stored_window_at_path(provider, path, session, before, budget)?;
            if window.start == 0 || page_has_conversation(&window.messages, min_rows) {
                return Ok(window);
            }
            last = Some(window);
        }
        return Ok(last.expect("budgets must not be empty"));
    }

    let started = std::time::Instant::now();
    let max_raw_scan = if before.is_some() {
        MAX_BACKFILL_RAW_SCAN_BYTES
    } else {
        MAX_INITIAL_RAW_SCAN_BYTES
    };
    let mut file =
        File::open(path).map_err(|error| StoredHistoryFailure::Unavailable.error(error))?;
    let total = file
        .metadata()
        .map_err(|error| StoredHistoryFailure::Unavailable.error(error))?
        .len();
    let until = before.unwrap_or(total).min(total);

    let mut accumulated: Option<CompactedPage> = None;
    let mut total_read_us: u128 = 0;
    let mut last_window: Option<StoredWindow> = None;

    for &target_effective in budgets {
        let (cursor, delta_effective, remaining_raw, allow_first_over_budget) = match &accumulated {
            None => (until, target_effective, max_raw_scan, true),
            Some(page) => {
                if page.start == 0 {
                    break;
                }
                let rem_eff = target_effective.saturating_sub(page.effective_bytes);
                let rem_raw = max_raw_scan.saturating_sub(page.raw_bytes);
                if rem_eff == 0 || rem_raw == 0 {
                    continue;
                }
                (page.start, rem_eff, rem_raw, false)
            }
        };

        let reading = std::time::Instant::now();
        let chunk = read_compacted_page_before_file(
            &mut file,
            cursor,
            delta_effective,
            remaining_raw,
            allow_first_over_budget,
        )
        .map_err(|error| StoredHistoryFailure::Corrupt.error(error))?;
        total_read_us += reading.elapsed().as_micros();

        if chunk.end > 0 && chunk.start >= chunk.end && accumulated.is_none() {
            return Err(StoredHistoryFailure::Corrupt
                .error("Stored history record exceeds backward scan limit"));
        }

        let grew = match &mut accumulated {
            None => {
                accumulated = Some(chunk);
                true
            }
            Some(existing) => {
                if chunk.lines.is_empty() {
                    false
                } else {
                    let mut combined = chunk.lines;
                    combined.append(&mut existing.lines);
                    existing.start = chunk.start;
                    existing.raw_bytes = existing.raw_bytes.saturating_add(chunk.raw_bytes);
                    existing.effective_bytes = existing
                        .effective_bytes
                        .saturating_add(chunk.effective_bytes);
                    existing.lines = combined;
                    true
                }
            }
        };

        if !grew && last_window.is_some() {
            continue;
        }

        let page = accumulated.as_ref().expect("accumulated initialized");
        let record_window = super::super::jsonl_kernel::parse_stored_compacted_page(
            provider,
            session,
            path,
            page,
            WINDOW_BYTES,
        )
        .map_err(|error| StoredHistoryFailure::Corrupt.error(error))?;
        let window = project_stored_input(
            provider,
            path,
            session,
            StoredInput::Records(record_window),
            started,
            total_read_us,
        )?;
        if window.start == 0 || page_has_conversation(&window.messages, min_rows) {
            return Ok(window);
        }
        last_window = Some(window);
    }

    Ok(last_window.expect("budgets must not be empty"))
}

#[cfg(test)]
mod tests;
