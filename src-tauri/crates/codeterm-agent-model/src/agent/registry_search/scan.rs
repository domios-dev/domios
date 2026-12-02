use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use super::{
    match_messages, ProviderScan, ScanCtx, SessionMatchMode, SessionSearchHit, SessionSkipReason,
    ANY_TERM_CANDIDATE_BUDGET_PER_PROVIDER,
};
use crate::agent::provider::{
    AgentProvider, SessionContentQuery, SessionContentSource, SessionMetadata,
};

/// Worker threads that prefilter one provider's session files.
const FILE_PROBE_WORKERS: usize = 8;
/// A batch is the unit of early exit at `limit`: it starts small so a common
/// term reads a handful of files, then doubles so a rare term keeps every worker busy.
const FIRST_PROBE_BATCH: usize = FILE_PROBE_WORKERS;
const MAX_PROBE_BATCH: usize = FILE_PROBE_WORKERS * 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileProbe {
    Parse,
    Miss,
    Skip(SessionSkipReason),
}

#[derive(Default)]
struct ScanTally {
    hits: Vec<SessionSearchHit>,
    skipped: BTreeMap<SessionSkipReason, usize>,
    scanned: usize,
    parsed: usize,
}

impl ScanTally {
    fn skip(&mut self, reason: SessionSkipReason, sessions: usize) {
        *self.skipped.entry(reason).or_default() += sessions;
    }
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn normalize_project_path(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");
    if normalized.len() >= 3 {
        let bytes = normalized.as_bytes();
        if bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            normalized.remove(0);
        }
    }
    if is_windows_drive_path(&normalized) {
        let drive = normalized.as_bytes()[0].to_ascii_uppercase() as char;
        normalized.replace_range(0..1, &drive.to_string());
    }
    while normalized.len() > 1
        && normalized.ends_with('/')
        && !(normalized.len() == 3 && is_windows_drive_path(&normalized))
    {
        normalized.pop();
    }
    normalized
}

fn project_paths_match(candidate: Option<&str>, expected: &str) -> bool {
    let Some(candidate) = candidate else {
        return false;
    };
    let left = normalize_project_path(candidate);
    let right = normalize_project_path(expected);
    if is_windows_drive_path(&left) && is_windows_drive_path(&right) {
        left.eq_ignore_ascii_case(&right)
    } else {
        left == right
    }
}

const EMPTY_QUERY_PROJECT_DESCRIBE_BUDGET: usize = 64;

pub(super) fn list_provider_sessions(
    provider: &dyn AgentProvider,
    limit: usize,
    project_path: Option<&str>,
    describe_hits: bool,
) -> ProviderScan {
    let source = provider.session_content_source();
    let mut sessions: Vec<SessionMetadata> = provider
        .enumerate_sessions_for_search()
        .into_iter()
        .filter(|meta| {
            project_path.is_none_or(|project| {
                project_paths_match(meta.project_path.as_deref(), project)
                    || (source == SessionContentSource::SessionFile && meta.project_path.is_none())
            })
        })
        .collect();
    sessions.sort_by(|a, b| {
        b.modified_ts
            .unwrap_or(0)
            .cmp(&a.modified_ts.unwrap_or(0))
            .then_with(|| a.session_id.cmp(&b.session_id))
    });

    let mut hits = Vec::with_capacity(limit.min(sessions.len()));
    let mut scanned = 0usize;
    if let Some(expected) = project_path {
        let describe_budget = limit
            .saturating_mul(4)
            .clamp(EMPTY_QUERY_PROJECT_DESCRIBE_BUDGET, 256);
        let mut described = 0usize;
        for mut meta in sessions {
            if hits.len() >= limit {
                break;
            }
            scanned += 1;
            if meta.project_path.is_none() {
                if described >= describe_budget {
                    break;
                }
                described += 1;
                meta = provider.describe_session_for_search(&meta);
                if !project_paths_match(meta.project_path.as_deref(), expected) {
                    continue;
                }
            } else if describe_hits && meta.title.is_none() {
                meta = provider.describe_session_for_search(&meta);
            }
            hits.push(SessionSearchHit {
                meta,
                snippets: Vec::new(),
                match_count: 0,
            });
        }
    } else {
        sessions.truncate(limit);
        for mut meta in sessions {
            scanned += 1;
            if describe_hits && (meta.project_path.is_none() || meta.title.is_none()) {
                meta = provider.describe_session_for_search(&meta);
            }
            hits.push(SessionSearchHit {
                meta,
                snippets: Vec::new(),
                match_count: 0,
            });
        }
    }

    ProviderScan {
        provider: provider.id().to_string(),
        hits,
        skipped: Vec::new(),
        scanned,
    }
}

pub(super) fn scan_provider(provider: &dyn AgentProvider, ctx: &ScanCtx) -> ProviderScan {
    let started = Instant::now();
    let source = provider.session_content_source();
    let mut sessions: Vec<SessionMetadata> = provider
        .enumerate_sessions_for_search()
        .into_iter()
        .filter(|meta| {
            ctx.project_path.as_deref().is_none_or(|project| {
                project_paths_match(meta.project_path.as_deref(), project)
                    || (source == SessionContentSource::SessionFile && meta.project_path.is_none())
            })
        })
        .collect();
    let enumerated = sessions.len();
    let enumerate_ms = started.elapsed().as_millis();
    sessions.sort_by_key(|meta| std::cmp::Reverse(meta.modified_ts.unwrap_or(0)));

    let mut tally = ScanTally::default();
    match source {
        SessionContentSource::None if enumerated > 0 => {
            tally.skip(SessionSkipReason::NoContentSource, enumerated)
        }
        SessionContentSource::None => {}
        SessionContentSource::SessionFile => {
            scan_session_files(provider, sessions, ctx, &mut tally)
        }
        SessionContentSource::SharedStore => scan_shared_store(provider, sessions, ctx, &mut tally),
    }
    log::info!(
        "[sessions-search] provider={} source={source:?} sessions={enumerated} scanned={} parsed={} hits={} enumerate_ms={enumerate_ms} elapsed_ms={}",
        provider.id(),
        tally.scanned,
        tally.parsed,
        tally.hits.len(),
        started.elapsed().as_millis()
    );
    ProviderScan {
        provider: provider.id().to_string(),
        hits: tally.hits,
        skipped: tally.skipped.into_iter().collect(),
        scanned: tally.scanned,
    }
}

fn scan_shared_store(
    provider: &dyn AgentProvider,
    sessions: Vec<SessionMetadata>,
    ctx: &ScanCtx,
    tally: &mut ScanTally,
) {
    let query = SessionContentQuery {
        max_bytes: ctx.byte_cap,
        hint_terms: ctx.store_hint_terms.clone(),
    };
    for meta in sessions {
        if scan_is_complete(ctx, tally) {
            break;
        }
        tally.scanned += 1;
        let Some(content) = provider.read_session_content(&meta.session_id, &query) else {
            tally.skip(SessionSkipReason::Unreadable, 1);
            continue;
        };
        tally.parsed += 1;
        match match_messages(
            meta,
            &content.messages,
            &ctx.lowered_terms,
            ctx.max_snippets,
            ctx.match_mode,
        ) {
            Some(hit) => tally.hits.push(hit),
            None if content.truncated => tally.skip(SessionSkipReason::ContentTruncated, 1),
            None => {}
        }
    }
}

/// Prefilters a batch of files in parallel on raw bytes, then parses the
/// survivors in recency order, so only candidate files pay for a full parse.
fn scan_session_files(
    provider: &dyn AgentProvider,
    sessions: Vec<SessionMetadata>,
    ctx: &ScanCtx,
    tally: &mut ScanTally,
) {
    let hint_finders: Vec<regex::bytes::Regex> = ctx
        .hint_terms
        .iter()
        .filter_map(|term| regex::bytes::Regex::new(&regex::escape(term)).ok())
        .collect();
    let mut rest = sessions.as_slice();
    let mut batch_len = FIRST_PROBE_BATCH;
    while !rest.is_empty() && !scan_is_complete(ctx, tally) {
        let remaining_budget = if ctx.match_mode == SessionMatchMode::AnyTermRanked {
            ANY_TERM_CANDIDATE_BUDGET_PER_PROVIDER.saturating_sub(tally.scanned)
        } else {
            usize::MAX
        };
        let (batch, tail) = rest.split_at(batch_len.min(rest.len()).min(remaining_budget));
        rest = tail;
        batch_len = (batch_len * 2).min(MAX_PROBE_BATCH);
        let probes = probe_batch(batch, ctx.byte_cap, &hint_finders, ctx.match_mode);
        for (meta, probe) in batch.iter().zip(probes) {
            if scan_is_complete(ctx, tally) {
                break;
            }
            tally.scanned += 1;
            match probe {
                FileProbe::Skip(reason) => tally.skip(reason, 1),
                FileProbe::Miss => {}
                FileProbe::Parse => {
                    let mut candidate = meta.clone();
                    let mut described = false;
                    if let Some(expected_project) = ctx.project_path.as_deref() {
                        if candidate.project_path.is_none() {
                            candidate = provider.describe_session_for_search(&candidate);
                            described = true;
                            if !project_paths_match(
                                candidate.project_path.as_deref(),
                                expected_project,
                            ) {
                                continue;
                            }
                        }
                    }
                    tally.parsed += 1;
                    let Ok(messages) =
                        provider.parse_session_messages(Path::new(&candidate.file_path))
                    else {
                        tally.skip(SessionSkipReason::Unreadable, 1);
                        continue;
                    };
                    if let Some(mut hit) = match_messages(
                        candidate,
                        &messages,
                        &ctx.lowered_terms,
                        ctx.max_snippets,
                        ctx.match_mode,
                    ) {
                        if ctx.project_path.is_none() && !described {
                            hit.meta = provider.describe_session_for_search(&hit.meta);
                        }
                        tally.hits.push(hit);
                    }
                }
            }
        }
    }
}

fn scan_is_complete(ctx: &ScanCtx, tally: &ScanTally) -> bool {
    match ctx.match_mode {
        SessionMatchMode::AllTerms => tally.hits.len() >= ctx.limit,
        SessionMatchMode::AnyTermRanked => tally.scanned >= ANY_TERM_CANDIDATE_BUDGET_PER_PROVIDER,
    }
}

fn probe_batch(
    batch: &[SessionMetadata],
    byte_cap: u64,
    hint_finders: &[regex::bytes::Regex],
    mode: SessionMatchMode,
) -> Vec<FileProbe> {
    let next = AtomicUsize::new(0);
    let workers = FILE_PROBE_WORKERS.min(batch.len());
    let mut probes = vec![FileProbe::Parse; batch.len()];
    let done: Vec<Vec<(usize, FileProbe)>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    let mut out = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        let Some(meta) = batch.get(index) else { break };
                        out.push((
                            index,
                            probe_file(&meta.file_path, byte_cap, hint_finders, mode),
                        ));
                    }
                    out
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap_or_default())
            .collect()
    });
    for (index, probe) in done.into_iter().flatten() {
        probes[index] = probe;
    }
    probes
}

/// Unreadable metadata is not a skip: providers may hand back synthetic paths
/// whose size the filesystem can't report, so those go straight to the parser.
fn probe_file(
    file_path: &str,
    byte_cap: u64,
    hint_finders: &[regex::bytes::Regex],
    mode: SessionMatchMode,
) -> FileProbe {
    let Ok(meta) = std::fs::metadata(file_path) else {
        return FileProbe::Parse;
    };
    if meta.len() > byte_cap {
        return FileProbe::Skip(SessionSkipReason::OverByteCap);
    }
    if hint_finders.is_empty() {
        return FileProbe::Parse;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    let read =
        std::fs::File::open(file_path).and_then(|file| file.take(byte_cap).read_to_end(&mut bytes));
    if read.is_err() {
        return FileProbe::Skip(SessionSkipReason::Unreadable);
    }
    // A live session that grew past the cap after the stat is parsed, never judged on a prefix.
    if bytes.len() as u64 >= byte_cap {
        return FileProbe::Parse;
    }
    bytes.make_ascii_lowercase();
    let matches = match mode {
        SessionMatchMode::AllTerms => hint_finders.iter().all(|finder| finder.is_match(&bytes)),
        SessionMatchMode::AnyTermRanked => {
            hint_finders.iter().any(|finder| finder.is_match(&bytes))
        }
    };
    if matches {
        FileProbe::Parse
    } else {
        FileProbe::Miss
    }
}
