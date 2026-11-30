use std::{
    collections::{HashMap, VecDeque},
    fs::{File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::Path,
};

use codeterm_util::private_file;
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use super::super::{TranscriptForward, TranscriptRow};
use super::{wall_now_ms, ServiceContext, TranscriptContent, TranscriptRange, TranscriptStore};

const SAMPLES: &str = "routing_samples.jsonl";
const FEEDBACK: &str = "routing_feedback.jsonl";
const MAX_LOG_BYTES: u64 = 50 * 1024 * 1024;
const MAX_UNREAD_ROWS: usize = 100;
const MAX_CONTEXT_AGE_MS: u64 = 90_000;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Decision {
    pub rationale: String,
    pub action: String,
    pub target_tab_id: Option<String>,
    pub message: Option<String>,
    #[serde(default, deserialize_with = "deserialize_range")]
    pub source_range: Option<TranscriptRange>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ForwardedRange {
    #[serde(flatten)]
    range: TranscriptRange,
    target_tab_id: String,
    target_title: String,
}

fn relative_ms(at: u64, newest: u64) -> i64 {
    (i128::from(at) - i128::from(newest)).clamp(i128::from(i64::MIN), 0) as i64
}

fn deserialize_range<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<TranscriptRange>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Source {
    LocalConcierge,
    CloudConcierge,
    ExplicitSend,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RoutingSample {
    sample_id: String,
    ts: u64,
    source: Source,
    provider: String,
    model: Option<String>,
    #[serde(flatten)]
    pub(super) input: RoutingInput,
    range: TranscriptRange,
    pub decision: Decision,
    pub forward_id: Option<String>,
    pub latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub overridden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_decision: Option<Decision>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RoutingInput {
    owner_tab: OwnerTab,
    pub(super) open_tabs: Vec<OpenTab>,
    context_rows: Vec<ContextRow>,
    pub unread_rows: Vec<UnreadRow>,
    forwarded_ranges: Vec<ForwardedRange>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnerTab {
    id: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    recent_context: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpenTab {
    pub(super) id: String,
    pub(super) title: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ContextRow {
    seq: u64,
    dt_ms: i64,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sent_to: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UnreadRow {
    pub(super) seq: u64,
    #[serde(skip)]
    at_ms: u64,
    dt_ms: i64,
    pub text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Feedback {
    ts: u64,
    forward_id: String,
    range: TranscriptRange,
    verdict: String,
    note: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingLogSummary {
    log_path: std::path::PathBuf,
    feedback_path: std::path::PathBuf,
    total_samples: usize,
    send_count: usize,
    ignore_count: usize,
    wait_count: usize,
    error_count: usize,
    wrong_send_count: usize,
    good_send_count: usize,
    recent_samples: Vec<RoutingSample>,
}

impl RoutingSample {
    pub(super) fn new(
        source: Source,
        provider: String,
        model: Option<String>,
        input: RoutingInput,
        range: TranscriptRange,
        decision: Decision,
    ) -> Self {
        Self {
            sample_id: uuid::Uuid::new_v4().to_string(),
            ts: wall_now_ms(),
            source,
            provider,
            model,
            input,
            range,
            decision,
            forward_id: None,
            latency_ms: None,
            system_prompt: None,
            error: None,
            overridden: false,
            original_decision: None,
        }
    }
}

impl RoutingInput {
    pub(super) fn format_trigger_transcript(&self) -> String {
        let mut lines = vec![format!(
            "DEFAULT TARGET TAB: {} (id: {})",
            self.owner_tab.title, self.owner_tab.id
        )];
        let others: Vec<String> = self
            .open_tabs
            .iter()
            .filter(|tab| tab.id != self.owner_tab.id)
            .map(|tab| format!("{}={}", tab.title, tab.id))
            .collect();
        if !others.is_empty() {
            lines.push(format!(
                "OTHER OPEN TABS (use ONLY if explicitly named in speech): {}",
                others.join(", ")
            ));
        }
        if let Some(ctx) = self
            .owner_tab
            .recent_context
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            lines.push(format!("OWNER CONTEXT: {ctx}"));
        }
        lines.push("TRANSCRIPT:".into());
        for row in &self.context_rows {
            let already_sent = row.sent_to.is_some()
                || self
                    .forwarded_ranges
                    .iter()
                    .any(|sent| sent.range.from_seq <= row.seq && row.seq <= sent.range.to_seq);
            if !already_sent {
                lines.push(format!("[{}] (earlier unsent) {}", row.seq, row.text));
            }
        }
        for row in &self.unread_rows {
            lines.push(format!("[{}] {}", row.seq, row.text));
        }
        lines.join("\n")
    }

    pub(super) fn overlaps_forwarded(&self, range: TranscriptRange) -> bool {
        self.forwarded_ranges
            .iter()
            .any(|sent| sent.range.from_seq <= range.to_seq && range.from_seq <= sent.range.to_seq)
    }

    pub(super) fn select_range(
        &self,
        requested: Option<TranscriptRange>,
        fallback: TranscriptRange,
    ) -> Option<TranscriptRange> {
        let first = self
            .context_rows
            .first()
            .map(|row| row.seq)
            .or_else(|| self.unread_rows.first().map(|row| row.seq))?;
        let last = self.unread_rows.last()?.seq;
        let clamp = |range: TranscriptRange| {
            if range.from_seq == 0 || range.from_seq > range.to_seq {
                return None;
            }
            let range = TranscriptRange {
                from_seq: range.from_seq.max(first),
                to_seq: range.to_seq.min(last),
            };
            (range.from_seq <= range.to_seq).then_some(range)
        };
        let range = requested.and_then(clamp).or_else(|| clamp(fallback))?;
        if self.overlaps_forwarded(range) {
            return None;
        }
        Some(range)
    }

    pub(super) fn gather(
        svc: &ServiceContext,
        store: &TranscriptStore,
        owner: &str,
        range: TranscriptRange,
        _acked_seq: u64,
        previous: &[TranscriptForward],
    ) -> io::Result<Self> {
        let mut unread_rows = unread(store, range)?;
        let newest_at_ms = unread_rows.last().map_or(0, |row| row.at_ms);
        for row in &mut unread_rows {
            row.dt_ms = relative_ms(row.at_ms, newest_at_ms);
        }
        let context_rows = recent_window(
            store.recent_context(range.from_seq.saturating_sub(1))?,
            newest_at_ms,
            previous,
        );
        let owner_tab = {
            let mux = svc.mux.read();
            OwnerTab {
                id: owner.into(),
                title: mux.display_label_for_tab(owner).chars().take(160).collect(),
                recent_context: mux.get_tab(owner).and_then(|tab| {
                    tab.description
                        .as_deref()
                        .or_else(|| {
                            tab.agent_state
                                .as_ref()
                                .and_then(|state| state.last_turn_summary.as_deref())
                        })
                        .map(|text| text.chars().take(480).collect())
                }),
            }
        };
        Ok(Self {
            owner_tab,
            open_tabs: visible_tabs(svc),
            context_rows,
            unread_rows,
            forwarded_ranges: previous
                .iter()
                .map(|forward| ForwardedRange {
                    range: forward.range,
                    target_tab_id: forward.target_tab_id.clone(),
                    target_title: forward.target_title.clone(),
                })
                .collect(),
        })
    }
}

fn recent_window(
    rows: Vec<TranscriptRow>,
    first_at_ms: u64,
    previous: &[TranscriptForward],
) -> Vec<ContextRow> {
    let mut selected = Vec::new();
    for row in rows.into_iter().rev() {
        if matches!(row.content, TranscriptContent::Paused { .. }) {
            break;
        }
        let Some(row) = speech(row) else {
            continue;
        };
        if first_at_ms.saturating_sub(row.at_ms) > MAX_CONTEXT_AGE_MS {
            break;
        }
        selected.push(ContextRow {
            seq: row.seq,
            dt_ms: relative_ms(row.at_ms, first_at_ms),
            text: row.text,
            sent_to: previous
                .iter()
                .find(|f| f.range.from_seq <= row.seq && row.seq <= f.range.to_seq)
                .map(|f| f.target_tab_id.clone()),
        });
    }
    selected.reverse();
    selected
}

fn speech(row: TranscriptRow) -> Option<UnreadRow> {
    match row.content {
        TranscriptContent::Speech { text } => Some(UnreadRow {
            seq: row.seq,
            at_ms: row.at_ms,
            dt_ms: 0,
            text,
        }),
        _ => None,
    }
}

fn unread(store: &TranscriptStore, range: TranscriptRange) -> io::Result<Vec<UnreadRow>> {
    let mut rows = Vec::new();
    let mut from_seq = range.from_seq;
    while from_seq <= range.to_seq {
        let limit = (range.to_seq - from_seq + 1).min(MAX_UNREAD_ROWS as u64) as usize;
        let page = store.history(from_seq, limit)?;
        rows.extend(
            page.rows
                .into_iter()
                .take_while(|row| row.seq <= range.to_seq)
                .filter_map(speech),
        );
        if rows.len() > MAX_UNREAD_ROWS {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Select at most 100 transcript speech rows",
            ));
        }
        let Some(next) = page.next_from_seq else {
            break;
        };
        from_seq = next;
    }
    Ok(rows)
}

pub(super) fn visible_tabs(svc: &ServiceContext) -> Vec<OpenTab> {
    let mux = svc.mux.read();
    let mut tabs: Vec<_> = mux
        .all_tabs()
        .filter(|tab| !tab.hidden && !tab.is_transcript_router())
        .map(|tab| OpenTab {
            id: tab.id.clone(),
            title: mux.display_label_for_tab(&tab.id),
        })
        .collect();
    tabs.sort_by(|left, right| left.id.cmp(&right.id));
    tabs
}

pub(super) fn resolve_target(
    svc: &ServiceContext,
    owner: &str,
    requested: Option<&str>,
    tabs: &[OpenTab],
) -> (String, String) {
    let target = requested.and_then(|requested| {
        let requested = requested.trim();
        tabs.iter().find(|tab| tab.id == requested).or_else(|| {
            let requested = requested.to_lowercase();
            let mut titles = tabs
                .iter()
                .filter(|tab| tab.title.to_lowercase() == requested);
            titles.next().filter(|_| titles.next().is_none())
        })
    });
    target.map_or_else(
        || (owner.into(), svc.mux.read().display_label_for_tab(owner)),
        |tab| (tab.id.clone(), tab.title.clone()),
    )
}

// Call under the store's forward gate so JSONL records cannot interleave.
fn append(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    let (mut file, start, needs_newline) = match private_file::open_owner_only(path, MAX_LOG_BYTES)
    {
        Ok(mut reader) => {
            let start = reader.seek(SeekFrom::End(0))?;
            let needs_newline = if start > 0 {
                reader.seek(SeekFrom::End(-1))?;
                let mut byte = [0];
                reader.read_exact(&mut byte)?;
                byte[0] != b'\n'
            } else {
                false
            };
            (
                OpenOptions::new().append(true).open(path)?,
                start,
                needs_newline,
            )
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            (private_file::create_new_owner_only(path)?, 0, false)
        }
        Err(error) => return Err(error),
    };
    if needs_newline {
        line.insert(0, b'\n');
    }
    if start + line.len() as u64 > MAX_LOG_BYTES {
        return Err(io::Error::other("Transcript training log is full"));
    }
    if let Err(error) = file.write_all(&line).and_then(|()| file.sync_data()) {
        file.set_len(start)?;
        file.sync_data()?;
        return Err(error);
    }
    Ok(())
}

pub(super) fn log(store: &TranscriptStore, sample: &RoutingSample) {
    let _gate = store.inner.forward_gate.lock();
    log_locked(store, sample);
}

pub(super) fn log_locked(store: &TranscriptStore, sample: &RoutingSample) {
    if let Err(error) = append(&store.inner.root.join(SAMPLES), sample) {
        log::debug!("[live-transcript] routing sample unavailable: {error}");
    }
}

impl ServiceContext {
    pub fn record_live_transcript_feedback(
        &self,
        owner: &str,
        forward_id: &str,
        verdict: &str,
        note: Option<String>,
    ) -> io::Result<TranscriptForward> {
        let store = self.open_live_transcript(owner).map_err(io::Error::other)?;
        let forward = store.update_forward_feedback(forward_id, verdict, |forward| {
            append(
                &store.inner.root.join(FEEDBACK),
                &Feedback {
                    ts: wall_now_ms(),
                    forward_id: forward_id.into(),
                    range: forward.range,
                    verdict: verdict.into(),
                    note,
                },
            )
        })?;
        self.emit_live_transcript_changed(owner);
        Ok(forward)
    }
}

impl TranscriptStore {
    pub fn training_log_summary(&self, limit: usize) -> io::Result<TrainingLogSummary> {
        let _gate = self.inner.forward_gate.lock();
        let log_path = self.inner.root.join(SAMPLES);
        let feedback_path = self.inner.root.join(FEEDBACK);
        let mut total_samples = 0;
        let mut send_count = 0;
        let mut ignore_count = 0;
        let mut wait_count = 0;
        let mut error_count = 0;
        let mut recent = VecDeque::new();
        let limit = limit.min(200);
        visit::<RoutingSample>(&log_path, |sample| {
            total_samples += 1;
            match sample.decision.action.as_str() {
                "send" => send_count += 1,
                "ignore" => ignore_count += 1,
                "wait" => wait_count += 1,
                "error" => error_count += 1,
                _ => {}
            }
            if sample.decision.action != "error" && sample.error.is_some() {
                error_count += 1;
            }
            if limit != 0 {
                if recent.len() == limit {
                    recent.pop_front();
                }
                recent.push_back(sample);
            }
        })?;
        let mut verdicts = HashMap::new();
        visit::<Feedback>(&feedback_path, |feedback| {
            verdicts.insert(feedback.forward_id, feedback.verdict);
        })?;
        Ok(TrainingLogSummary {
            log_path,
            feedback_path,
            total_samples,
            send_count,
            ignore_count,
            wait_count,
            error_count,
            wrong_send_count: verdicts
                .values()
                .filter(|verdict| verdict.as_str() == "wrong_send")
                .count(),
            good_send_count: verdicts
                .values()
                .filter(|verdict| verdict.as_str() == "good_send")
                .count(),
            recent_samples: recent.into_iter().rev().collect(),
        })
    }
}

fn visit<T: DeserializeOwned>(path: &Path, mut on_row: impl FnMut(T)) -> io::Result<()> {
    let file: File = match private_file::open_owner_only(path, MAX_LOG_BYTES) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? != 0 {
        if let Ok(value) = serde_json::from_slice(&line) {
            on_row(value);
        }
        line.clear();
    }
    Ok(())
}
