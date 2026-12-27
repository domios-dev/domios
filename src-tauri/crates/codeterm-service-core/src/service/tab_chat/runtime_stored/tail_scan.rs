//! Incremental effective-byte backward scan for file-backed stored history.
//!
//! Inline encoded blobs (e.g. base64 screenshots in tool outputs) are compacted
//! at the byte level while scanning backwards, so page budgets reflect real
//! conversation weight rather than raw picture bytes while disk scan work and
//! peak RAM stay strictly bounded.

use std::fs::File;
use std::path::Path;

use codeterm_plugin::jsonl_window::compact::{read_compacted_page_before_file, CompactedPage};

use super::{
    page_has_conversation, project_stored_input, read_stored_window_at_path, StoredHistoryFailure,
    StoredInput, StoredWindow, WINDOW_BYTES,
};
use crate::agent::provider::AgentProvider;

/// Maximum raw disk bytes scanned on one initial open when skipping large inline pictures.
pub(super) const MAX_INITIAL_RAW_SCAN_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum raw disk bytes scanned on one backfill request when skipping large inline pictures.
pub(super) const MAX_BACKFILL_RAW_SCAN_BYTES: u64 = 8 * 1024 * 1024;

pub(super) fn read_stored_tail_at_path(
    provider: &dyn AgentProvider,
    path: &Path,
    session: &str,
    budgets: &[u64],
    before: Option<u64>,
    min_rows: usize,
) -> Result<StoredWindow, String> {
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
