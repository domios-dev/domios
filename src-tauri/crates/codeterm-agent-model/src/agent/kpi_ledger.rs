//! `insert` does not check the feature flag itself; callers must consult
//! [`kpi_ledger_enabled`] first.

use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

pub use codeterm_plan::service_plan::state::analytics::TabCreatedKind;

mod analytics;
pub use unit_judgments::{JudgingPass, UnitJudgmentCounts, JUDGMENT_REQUEST_VERSION};
mod board_queries;
mod runtime_usage;
mod source_keys;
pub use source_keys::normalize_usage_source_key;
mod unit_judgments;
mod usage_fact;
pub use usage_fact::{
    CleanHistoryError, CleanHistoryOutcome, TranscriptCoverage, UsageAuditCheck, UsageAuditReport,
    UsageCandidate, UsageWrite, REASON_NO_TRANSCRIPT, REASON_UNATTRIBUTED,
};
mod usage_bindings;
pub use usage_bindings::UsageBinding;
mod usage_rows;
pub use board_queries::DailyTokenUsage;

pub use usage_rows::{CumulativeUsage, RebuiltResponse, UsageCursorState, UsageRebuildOutcome};

const CURRENT_KPI_SCHEMA_VERSION: u32 = 10;

const EVENT_COLUMNS: &str = r#"
    schema_version, plan_id, task_id, tab_id, role, provider, model,
    ts, kind, bytes, input_tokens, uncached_input_tokens, output_tokens,
    dedup_key, workspace_id, tab_kind,
    team_id, effort, quota_weekly_pct, work_unit_id, duration_ms
"#;

/// Streamed lines of one response report growing usage, so a live repeat keeps the
/// largest figure per field instead of adding a second row. A later partial must not
/// shrink a larger observation of the same response.
const TOKEN_USAGE_MERGE: &str = r#"
    ON CONFLICT(dedup_key) WHERE dedup_key IS NOT NULL DO UPDATE SET
        input_tokens = MAX(COALESCE(input_tokens, 0), COALESCE(excluded.input_tokens, 0)),
        uncached_input_tokens =
            MAX(COALESCE(uncached_input_tokens, 0), COALESCE(excluded.uncached_input_tokens, 0)),
        output_tokens = MAX(COALESCE(output_tokens, 0), COALESCE(excluded.output_tokens, 0)),
        bytes = MAX(COALESCE(input_tokens, 0), COALESCE(excluded.input_tokens, 0))
              + MAX(COALESCE(output_tokens, 0), COALESCE(excluded.output_tokens, 0)),
        duration_ms = MAX(COALESCE(duration_ms, excluded.duration_ms),
                          COALESCE(excluded.duration_ms, duration_ms)),
        quota_weekly_pct = excluded.quota_weekly_pct
"#;

/// A rebuild re-derives the response from its transcript, so the new figures replace
/// the stored ones, including a shorter span.
const TOKEN_USAGE_REPLACE: &str = r#"
    ON CONFLICT(dedup_key) WHERE dedup_key IS NOT NULL DO UPDATE SET
        input_tokens = excluded.input_tokens,
        uncached_input_tokens = excluded.uncached_input_tokens,
        output_tokens = excluded.output_tokens,
        bytes = COALESCE(excluded.input_tokens, 0) + COALESCE(excluded.output_tokens, 0),
        duration_ms = excluded.duration_ms,
        quota_weekly_pct = excluded.quota_weekly_pct,
        ts = excluded.ts
"#;

/// Explicit missing-reason sentinels written into identity columns the fold GROUPs by.
/// `quota_weekly_pct` stays NULL when unavailable; [`identity_missing::QUOTA_UNAVAILABLE`]
/// names that reason for writers (no parallel reason column).
pub mod identity_missing {
    pub const PROVIDER_NOT_REPORTED: &str = "provider_not_reported";
    pub const MODEL_NOT_REPORTED: &str = "model_not_reported";
    pub const EFFORT_NOT_REPORTED: &str = "effort_not_reported";
    pub const NO_ROLE: &str = "no_role";
    pub const WORKSPACE_NOT_RECORDED: &str = "workspace_not_recorded";
    pub const NO_TEAM: &str = "no_team";
    pub const NO_PLAN: &str = "no_plan";
    pub const QUOTA_UNAVAILABLE: &str = "quota_unavailable";
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KpiEventKind {
    Send,
    Report,
    Spawn,
    Nudge,
    Heartbeat,
    Poll,
    Bounce,
    Accept,
    TokenUsage,
    Compaction,
    TabCreated,
    /// Executor self-minus for Overview quality (never stores message text).
    QualityMinus,
}

impl KpiEventKind {
    pub fn label(self) -> &'static str {
        match self {
            KpiEventKind::Send => "send",
            KpiEventKind::Report => "report",
            KpiEventKind::Spawn => "spawn",
            KpiEventKind::Nudge => "nudge",
            KpiEventKind::Heartbeat => "heartbeat",
            KpiEventKind::Poll => "poll",
            KpiEventKind::Bounce => "bounce",
            KpiEventKind::Accept => "accept",
            KpiEventKind::TokenUsage => "token_usage",
            KpiEventKind::Compaction => "compaction",
            KpiEventKind::TabCreated => "tab_created",
            KpiEventKind::QualityMinus => "quality_minus",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "send" => Some(KpiEventKind::Send),
            "report" => Some(KpiEventKind::Report),
            "spawn" => Some(KpiEventKind::Spawn),
            "nudge" => Some(KpiEventKind::Nudge),
            "heartbeat" => Some(KpiEventKind::Heartbeat),
            "poll" => Some(KpiEventKind::Poll),
            "bounce" => Some(KpiEventKind::Bounce),
            "accept" => Some(KpiEventKind::Accept),
            "token_usage" => Some(KpiEventKind::TokenUsage),
            "compaction" => Some(KpiEventKind::Compaction),
            "tab_created" => Some(KpiEventKind::TabCreated),
            "quality_minus" => Some(KpiEventKind::QualityMinus),
            _ => None,
        }
    }

    /// Drives per-kind aggregation without a `SELECT DISTINCT kind` round trip.
    pub const ALL: [KpiEventKind; 12] = [
        KpiEventKind::Send,
        KpiEventKind::Report,
        KpiEventKind::Spawn,
        KpiEventKind::Nudge,
        KpiEventKind::Heartbeat,
        KpiEventKind::Poll,
        KpiEventKind::Bounce,
        KpiEventKind::Accept,
        KpiEventKind::TokenUsage,
        KpiEventKind::Compaction,
        KpiEventKind::TabCreated,
        KpiEventKind::QualityMinus,
    ];
}

/// Stable identity for one quality-minus record. Effort is optional; never encodes message text.
pub fn quality_minus_dedup_key(reason: &str, effort: Option<&str>, nonce: &str) -> String {
    let effort = effort
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("-");
    format!("quality_minus:{reason}:{effort}:{nonce}")
}

/// Parse effort from a quality-minus dedup key (`quality_minus:{reason}:{effort}:{nonce}`).
pub fn quality_minus_effort_from_dedup(dedup_key: &str) -> Option<String> {
    let mut parts = dedup_key.split(':');
    if parts.next() != Some("quality_minus") {
        return None;
    }
    let _reason = parts.next()?;
    let effort = parts.next()?;
    if effort == "-" || effort.is_empty() {
        None
    } else {
        Some(effort.to_string())
    }
}

/// Parse reason from a quality-minus dedup key.
pub fn quality_minus_reason_from_dedup(dedup_key: &str) -> Option<String> {
    let mut parts = dedup_key.split(':');
    if parts.next() != Some("quality_minus") {
        return None;
    }
    parts.next().map(str::to_string)
}

/// Stable retry key for a plan-review accept/bounce verdict.
pub fn review_verdict_dedup_key(task_id: &str, review_round: u32, verdict: KpiEventKind) -> String {
    format!("{task_id}:{review_round}:{}", verdict.label())
}

/// Round under review when bounce has already bumped `task.review_round`.
pub fn review_bounce_kpi_round(post_bounce_review_round: u32) -> u32 {
    post_bounce_review_round.saturating_sub(1)
}

/// Owner-message Overview unit id — must match `read_owner_message_units`.
pub fn owner_message_unit_id(send_event_id: i64) -> String {
    format!("owner:{send_event_id}")
}

/// Stable retry key for an explicit owner-repeat bounce charged to an owner unit.
pub fn owner_repeat_bounce_dedup_key(owner_unit_id: &str) -> String {
    format!("{owner_unit_id}:bounce")
}

/// Token breakdown for `token_usage` events. `input` counts every input token the
/// provider billed (cached included); `uncached_input` is the freshly-processed slice.
pub use codeterm_plugin::token_usage::TokenCounts;

/// The ledger stamps `schema_version` and `id` at insert time; callers never supply them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KpiEventInput {
    pub plan_id: Option<String>,
    pub task_id: Option<String>,
    pub tab_id: String,
    pub role: Option<String>,
    pub provider: String,
    pub model: Option<String>,
    pub timestamp: u64,
    pub kind: KpiEventKind,
    pub bytes: u64,
    /// Only `TokenUsage` events carry this; every other kind leaves it `None`.
    pub tokens: Option<TokenCounts>,
    /// Stable per-event identity (e.g. a report id, or `task_id:round:verdict`) that
    /// makes a retried choke-point call a no-op instead of a second row. `None` for
    /// kinds with no natural retry-safe identity yet.
    pub dedup_key: Option<String>,
    /// The workspace the tab belonged to when the event was written; never back-filled.
    pub workspace_id: Option<String>,
    /// Only `TabCreated` events carry this.
    pub tab_kind: Option<TabCreatedKind>,
    /// Team charged for the event; may hold [`identity_missing::NO_TEAM`].
    pub team_id: Option<String>,
    /// Reasoning effort identity; may hold [`identity_missing::EFFORT_NOT_REPORTED`].
    pub effort: Option<String>,
    /// Weekly quota percent for `token_usage`; NULL means [`identity_missing::QUOTA_UNAVAILABLE`].
    pub quota_weekly_pct: Option<f64>,
    /// Stable unit the fold COUNTs DISTINCT; always filled by attribution writers.
    pub work_unit_id: Option<String>,
    /// Wall duration for `token_usage` (and any kind that carries it).
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KpiEventRecord {
    pub id: i64,
    pub schema_version: u32,
    pub plan_id: Option<String>,
    pub task_id: Option<String>,
    pub tab_id: String,
    pub role: Option<String>,
    pub provider: String,
    pub model: Option<String>,
    pub timestamp: u64,
    pub kind: KpiEventKind,
    pub bytes: u64,
    pub tokens: Option<TokenCounts>,
    pub dedup_key: Option<String>,
    pub workspace_id: Option<String>,
    pub tab_kind: Option<TabCreatedKind>,
    pub team_id: Option<String>,
    pub effort: Option<String>,
    pub quota_weekly_pct: Option<f64>,
    pub work_unit_id: Option<String>,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KindAggregate {
    pub kind: KpiEventKind,
    pub count: u64,
    pub total_bytes: u64,
    pub p50_bytes: u64,
    pub p95_bytes: u64,
}

/// `plan_id: None` is the unattributable/workspace-scope bucket. Only `token_usage`
/// rows carry token columns, so `turns` counts the rows that reported a usage record.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PlanAggregate {
    pub plan_id: Option<String>,
    pub count: u64,
    pub total_bytes: u64,
    pub turns: u64,
    pub input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
}

/// One `(provider, model)` bucket of machine-wide `token_usage` rows. `model: None`
/// is the ledger's own unresolved identity, kept as its own bucket rather than
/// folded into a neighbour or guessed from the provider.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderModelUsage {
    pub provider: String,
    pub model: Option<String>,
    pub turns: u64,
    pub input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
}

impl ProviderModelUsage {
    pub fn measured_tokens(&self) -> u64 {
        self.input_tokens.saturating_add(self.output_tokens)
    }
}

#[derive(Default)]
struct ProviderModelCache {
    entry: Option<(u64, Vec<ProviderModelUsage>)>,
    reads: u64,
}

pub struct KpiLedger {
    conn: Mutex<Connection>,
    db_path: std::path::PathBuf,
    /// Bumped on every commit so a cached analytics read knows it is stale.
    generation: AtomicU64,
    /// Bumped only when `token_usage` rows change, so non-token writes keep the
    /// provider/model spend cache warm.
    token_usage_generation: AtomicU64,
    last_read_at: AtomicU64,
    /// Cached `clean_started_at` mark (`u64::MAX` when unset); avoids per-row SQL checks.
    clean_started_at: AtomicU64,
    analytics_cache: Mutex<analytics::AggregateCache>,
    provider_model_cache: Mutex<ProviderModelCache>,
    /// Single-flight flag of the background Jev judging pass.
    judging: std::sync::atomic::AtomicBool,
}

impl KpiLedger {
    /// Own db file, not `orchestration.db` — schema migrates independently of the report ledger's.
    pub fn open(data_dir: &std::path::Path) -> Result<Self, String> {
        std::fs::create_dir_all(data_dir).map_err(|e| format!("create data dir: {}", e))?;
        Self::open_at(&data_dir.join("kpi_ledger.db"))
    }

    pub fn release_file(&self) -> Result<(), String> {
        let memory = Connection::open_in_memory().map_err(|e| format!("open :memory:: {}", e))?;
        let file = std::mem::replace(&mut *self.conn.lock(), memory);
        file.close()
            .map_err(|(_, error)| format!("close kpi.db: {error}"))
    }

    pub fn open_at(db_path: &std::path::Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create dir: {}", e))?;
        }
        let conn = Connection::open(db_path).map_err(|e| format!("open kpi_ledger.db: {}", e))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("set busy_timeout: {}", e))?;
        // A build older than the file's schema must say so, not fail inside a migration.
        let found = Self::user_version(&conn).map_err(|e| format!("read kpi schema: {}", e))?;
        if found > CURRENT_KPI_SCHEMA_VERSION {
            return Err(format!(
                "kpi ledger schema v{found} is newer than this build's v{CURRENT_KPI_SCHEMA_VERSION}; refusing to write"
            ));
        }
        Self::init_schema(&conn).map_err(|e| format!("init kpi ledger schema: {}", e))?;
        let clean_started_at = usage_fact::load_clean_cutoff(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
            db_path: db_path.to_path_buf(),
            generation: AtomicU64::new(0),
            token_usage_generation: AtomicU64::new(0),
            last_read_at: AtomicU64::new(0),
            clean_started_at: AtomicU64::new(
                clean_started_at.unwrap_or(usage_fact::UNSET_CLEAN_CUTOFF),
            ),
            analytics_cache: Mutex::default(),
            provider_model_cache: Mutex::default(),
            judging: std::sync::atomic::AtomicBool::new(false),
        })
    }

    fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            "#,
        )?;
        let user_version = Self::user_version(conn)?;
        Self::migrate(conn, user_version)?;
        conn.execute_batch("CREATE TABLE IF NOT EXISTS kpi_usage_source_owners (source_key TEXT PRIMARY KEY, provider TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS kpi_runtime_usage (response_key TEXT PRIMARY KEY, event_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS kpi_usage_session_sources (
                provider TEXT NOT NULL, session_id TEXT NOT NULL, source TEXT NOT NULL,
                PRIMARY KEY (provider, session_id));")?;
        conn.execute_batch(usage_bindings::USAGE_BINDINGS_SCHEMA)?;
        unit_judgments::init_schema(conn)?;
        Ok(())
    }

    fn migrate(conn: &Connection, from_version: u32) -> rusqlite::Result<()> {
        let mut version = from_version;
        loop {
            match version {
                0 => {
                    Self::create_v1_schema(conn)?;
                    version = 1;
                }
                1 => {
                    Self::add_v2_token_columns(conn)?;
                    version = 2;
                }
                2 => {
                    Self::add_v3_dedup_and_cursors(conn)?;
                    version = 3;
                }
                3 => {
                    Self::add_v4_workspace_and_tab_created(conn)?;
                    version = 4;
                }
                4 => {
                    Self::add_v5_response_identity(conn)?;
                    version = 5;
                }
                5 => {
                    conn.execute_batch(
                        "BEGIN IMMEDIATE;
                         CREATE INDEX IF NOT EXISTS idx_kpi_plan_totals ON kpi_events(plan_id, kind, bytes, input_tokens, uncached_input_tokens, output_tokens);
                         CREATE INDEX IF NOT EXISTS idx_kpi_token_days ON kpi_events(kind, ts / 86400, plan_id, provider, model, ts, input_tokens, uncached_input_tokens, output_tokens);
                         CREATE INDEX IF NOT EXISTS idx_kpi_model_totals ON kpi_events(kind, provider, model, input_tokens, uncached_input_tokens, output_tokens);
                         PRAGMA user_version = 6;
                         COMMIT;"
                    )?;
                    version = 6;
                }
                6 => {
                    Self::add_v7_hot_read_indexes_and_rollup(conn)?;
                    version = 7;
                }
                7 => {
                    Self::add_v8_identity_envelope(conn)?;
                    version = 8;
                }
                8 => {
                    conn.execute_batch(&format!(
                        "BEGIN IMMEDIATE;{}PRAGMA user_version = 9;COMMIT;",
                        usage_fact::USAGE_FACT_SCHEMA
                    ))?;
                    version = 9;
                }
                9 => {
                    conn.execute_batch(
                        "BEGIN IMMEDIATE;
                         ALTER TABLE kpi_usage_cursors ADD COLUMN input_stamp_ms INTEGER;
                         PRAGMA user_version = 10;
                         COMMIT;",
                    )?;
                    version = 10;
                }
                CURRENT_KPI_SCHEMA_VERSION => return Ok(()),
                _ if version > CURRENT_KPI_SCHEMA_VERSION => {
                    return Err(rusqlite::Error::InvalidQuery);
                }
                _ => return Err(rusqlite::Error::InvalidQuery),
            }
        }
    }

    pub fn create_v1_schema(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS kpi_events (
                id             INTEGER PRIMARY KEY AUTOINCREMENT,
                schema_version INTEGER NOT NULL,
                plan_id        TEXT,
                task_id        TEXT,
                tab_id        TEXT NOT NULL,
                role           TEXT,
                provider       TEXT NOT NULL,
                model          TEXT,
                ts             INTEGER NOT NULL,
                kind           TEXT NOT NULL,
                bytes          INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_kpi_events_plan ON kpi_events(plan_id);
            CREATE INDEX IF NOT EXISTS idx_kpi_events_kind ON kpi_events(kind);
            CREATE INDEX IF NOT EXISTS idx_kpi_events_ts ON kpi_events(ts);

            PRAGMA user_version = 1;
            "#,
        )
    }

    pub fn add_v2_token_columns(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            ALTER TABLE kpi_events ADD COLUMN input_tokens INTEGER;
            ALTER TABLE kpi_events ADD COLUMN uncached_input_tokens INTEGER;
            ALTER TABLE kpi_events ADD COLUMN output_tokens INTEGER;

            PRAGMA user_version = 2;
            "#,
        )
    }

    /// Partial index: `dedup_key` stays `NULL` (and unindexed) for kinds with no
    /// retry-safe identity yet, so only callers that opt in pay the uniqueness cost.
    /// `kpi_usage_cursors` persists the forward-only usage/compaction read position
    /// across daemon restarts — without it a restart re-reads each session file from
    /// byte/rowid zero and re-inserts every already-recorded row.
    pub fn add_v3_dedup_and_cursors(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            ALTER TABLE kpi_events ADD COLUMN dedup_key TEXT;

            CREATE UNIQUE INDEX IF NOT EXISTS idx_kpi_events_dedup
                ON kpi_events(dedup_key) WHERE dedup_key IS NOT NULL;

            CREATE TABLE IF NOT EXISTS kpi_usage_cursors (
                source_path   TEXT PRIMARY KEY,
                cursor_offset INTEGER NOT NULL
            );

            PRAGMA user_version = 3;
            "#,
        )
    }

    /// Earlier rows keep a null workspace and no tab-created events; the marks date
    /// where each figure starts, so analytics reads that history as not recorded.
    pub fn add_v4_workspace_and_tab_created(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            ALTER TABLE kpi_events ADD COLUMN workspace_id TEXT;
            ALTER TABLE kpi_events ADD COLUMN tab_kind TEXT;

            CREATE INDEX IF NOT EXISTS idx_kpi_events_kind_ts ON kpi_events(kind, ts);

            CREATE TABLE IF NOT EXISTS kpi_ledger_marks (
                mark     TEXT PRIMARY KEY,
                since_ts INTEGER NOT NULL
            );
            "#,
        )?;
        analytics::stamp_ledger_marks(conn)?;
        conn.execute_batch("PRAGMA user_version = 4;")
    }

    /// A token row must name the provider response it counts, so re-reading a range can
    /// only merge into rows it already made. Rows written before this stay until a rebuild.
    fn add_v5_response_identity(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            ALTER TABLE kpi_usage_cursors ADD COLUMN cumulative_input INTEGER;
            ALTER TABLE kpi_usage_cursors ADD COLUMN cumulative_cached INTEGER;
            ALTER TABLE kpi_usage_cursors ADD COLUMN cumulative_output INTEGER;
            ALTER TABLE kpi_usage_cursors ADD COLUMN cumulative_total INTEGER;

            CREATE TRIGGER IF NOT EXISTS kpi_token_usage_requires_identity
            BEFORE INSERT ON kpi_events
            WHEN NEW.kind = 'token_usage' AND NEW.dedup_key IS NULL
            BEGIN
                SELECT RAISE(ABORT, 'token_usage rows require a dedup_key');
            END;

            PRAGMA user_version = 5;
            "#,
        )
    }

    /// Indexes per-tab output-token reads and maintains a small `(provider, model)`
    /// rollup table so board-state spend reads never rescan the full `kpi_events` log.
    fn add_v7_hot_read_indexes_and_rollup(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            BEGIN IMMEDIATE;

            CREATE INDEX IF NOT EXISTS idx_kpi_tab_output_tokens
                ON kpi_events(tab_id, kind, output_tokens);

            CREATE TABLE IF NOT EXISTS kpi_provider_model_totals (
                provider              TEXT NOT NULL,
                model_is_null         INTEGER NOT NULL,
                model                 TEXT NOT NULL,
                turns                 INTEGER NOT NULL DEFAULT 0,
                input_tokens          INTEGER NOT NULL DEFAULT 0,
                uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens         INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (provider, model_is_null, model)
            );

            DELETE FROM kpi_provider_model_totals;

            INSERT INTO kpi_provider_model_totals (
                provider, model_is_null, model, turns,
                input_tokens, uncached_input_tokens, output_tokens
            )
            SELECT provider,
                   CASE WHEN model IS NULL THEN 1 ELSE 0 END,
                   COALESCE(model, ''),
                   COUNT(*),
                   COALESCE(SUM(input_tokens), 0),
                   COALESCE(SUM(uncached_input_tokens), 0),
                   COALESCE(SUM(output_tokens), 0)
            FROM kpi_events
            WHERE kind = 'token_usage'
            GROUP BY provider, CASE WHEN model IS NULL THEN 1 ELSE 0 END, COALESCE(model, '');

            CREATE TRIGGER IF NOT EXISTS kpi_model_totals_ai
            AFTER INSERT ON kpi_events
            WHEN NEW.kind = 'token_usage'
            BEGIN
                INSERT INTO kpi_provider_model_totals (
                    provider, model_is_null, model, turns,
                    input_tokens, uncached_input_tokens, output_tokens
                ) VALUES (
                    NEW.provider,
                    CASE WHEN NEW.model IS NULL THEN 1 ELSE 0 END,
                    COALESCE(NEW.model, ''),
                    1,
                    COALESCE(NEW.input_tokens, 0),
                    COALESCE(NEW.uncached_input_tokens, 0),
                    COALESCE(NEW.output_tokens, 0)
                )
                ON CONFLICT(provider, model_is_null, model) DO UPDATE SET
                    turns = turns + 1,
                    input_tokens = input_tokens + excluded.input_tokens,
                    uncached_input_tokens = uncached_input_tokens + excluded.uncached_input_tokens,
                    output_tokens = output_tokens + excluded.output_tokens;
            END;

            CREATE TRIGGER IF NOT EXISTS kpi_model_totals_ad
            AFTER DELETE ON kpi_events
            WHEN OLD.kind = 'token_usage'
            BEGIN
                UPDATE kpi_provider_model_totals SET
                    turns = turns - 1,
                    input_tokens = input_tokens - COALESCE(OLD.input_tokens, 0),
                    uncached_input_tokens = uncached_input_tokens - COALESCE(OLD.uncached_input_tokens, 0),
                    output_tokens = output_tokens - COALESCE(OLD.output_tokens, 0)
                WHERE provider = OLD.provider
                  AND model_is_null = (CASE WHEN OLD.model IS NULL THEN 1 ELSE 0 END)
                  AND model = COALESCE(OLD.model, '');
                DELETE FROM kpi_provider_model_totals
                WHERE provider = OLD.provider
                  AND model_is_null = (CASE WHEN OLD.model IS NULL THEN 1 ELSE 0 END)
                  AND model = COALESCE(OLD.model, '')
                  AND turns <= 0;
            END;

            CREATE TRIGGER IF NOT EXISTS kpi_model_totals_au_same
            AFTER UPDATE ON kpi_events
            WHEN OLD.kind = 'token_usage'
              AND NEW.kind = 'token_usage'
              AND OLD.provider = NEW.provider
              AND OLD.model IS NEW.model
            BEGIN
                UPDATE kpi_provider_model_totals SET
                    input_tokens = input_tokens + COALESCE(NEW.input_tokens, 0) - COALESCE(OLD.input_tokens, 0),
                    uncached_input_tokens = uncached_input_tokens + COALESCE(NEW.uncached_input_tokens, 0) - COALESCE(OLD.uncached_input_tokens, 0),
                    output_tokens = output_tokens + COALESCE(NEW.output_tokens, 0) - COALESCE(OLD.output_tokens, 0)
                WHERE provider = NEW.provider
                  AND model_is_null = (CASE WHEN NEW.model IS NULL THEN 1 ELSE 0 END)
                  AND model = COALESCE(NEW.model, '');
            END;

            CREATE TRIGGER IF NOT EXISTS kpi_model_totals_au_old
            AFTER UPDATE ON kpi_events
            WHEN OLD.kind = 'token_usage'
              AND NOT (NEW.kind = 'token_usage' AND OLD.provider = NEW.provider AND OLD.model IS NEW.model)
            BEGIN
                UPDATE kpi_provider_model_totals SET
                    turns = turns - 1,
                    input_tokens = input_tokens - COALESCE(OLD.input_tokens, 0),
                    uncached_input_tokens = uncached_input_tokens - COALESCE(OLD.uncached_input_tokens, 0),
                    output_tokens = output_tokens - COALESCE(OLD.output_tokens, 0)
                WHERE provider = OLD.provider
                  AND model_is_null = (CASE WHEN OLD.model IS NULL THEN 1 ELSE 0 END)
                  AND model = COALESCE(OLD.model, '');
                DELETE FROM kpi_provider_model_totals
                WHERE provider = OLD.provider
                  AND model_is_null = (CASE WHEN OLD.model IS NULL THEN 1 ELSE 0 END)
                  AND model = COALESCE(OLD.model, '')
                  AND turns <= 0;
            END;

            CREATE TRIGGER IF NOT EXISTS kpi_model_totals_au_new
            AFTER UPDATE ON kpi_events
            WHEN NEW.kind = 'token_usage'
              AND NOT (OLD.kind = 'token_usage' AND OLD.provider = NEW.provider AND OLD.model IS NEW.model)
            BEGIN
                INSERT INTO kpi_provider_model_totals (
                    provider, model_is_null, model, turns,
                    input_tokens, uncached_input_tokens, output_tokens
                ) VALUES (
                    NEW.provider,
                    CASE WHEN NEW.model IS NULL THEN 1 ELSE 0 END,
                    COALESCE(NEW.model, ''),
                    1,
                    COALESCE(NEW.input_tokens, 0),
                    COALESCE(NEW.uncached_input_tokens, 0),
                    COALESCE(NEW.output_tokens, 0)
                )
                ON CONFLICT(provider, model_is_null, model) DO UPDATE SET
                    turns = turns + 1,
                    input_tokens = input_tokens + excluded.input_tokens,
                    uncached_input_tokens = uncached_input_tokens + excluded.uncached_input_tokens,
                    output_tokens = output_tokens + excluded.output_tokens;
            END;

            PRAGMA user_version = 7;
            COMMIT;
            "#,
        )
    }

    /// Identity envelope columns every kind can carry; `token_usage` also stores
    /// `quota_weekly_pct` and `duration_ms` beside the existing token fields.
    pub fn add_v8_identity_envelope(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            r#"
            ALTER TABLE kpi_events ADD COLUMN team_id TEXT;
            ALTER TABLE kpi_events ADD COLUMN effort TEXT;
            ALTER TABLE kpi_events ADD COLUMN quota_weekly_pct REAL;
            ALTER TABLE kpi_events ADD COLUMN work_unit_id TEXT;
            ALTER TABLE kpi_events ADD COLUMN duration_ms INTEGER;

            CREATE INDEX IF NOT EXISTS idx_kpi_events_work_unit
                ON kpi_events(work_unit_id) WHERE work_unit_id IS NOT NULL;

            PRAGMA user_version = 8;
            "#,
        )
    }

    fn user_version(conn: &Connection) -> rusqlite::Result<u32> {
        conn.query_row("PRAGMA user_version", [], |r| {
            let version = r.get::<_, i64>(0)?;
            Ok(version as u32)
        })
    }

    fn committed(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn committed_token_usage(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.token_usage_generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Redundant/superseded indexes dropped in background maintenance so first start
    /// never stalls on DDL.
    pub const DEAD_INDEXES: [&'static str; 3] = [
        "idx_kpi_events_plan",
        "idx_kpi_events_kind",
        "idx_kpi_model_totals",
    ];

    /// Unattributed non-metric coordination events (`plan_id IS NULL` or `'no_plan'`,
    /// excluding `token_usage`, `tab_created`, `quality_minus`, task-bound `bounce`, and
    /// owner-message `send` rows read by 90-day Overview / Jev judgments) older than 31 days
    /// are pruned in bounded background batches.
    pub const UNREAD_COORDINATION_RETENTION_SECS: u64 = 31 * 86_400;

    pub(crate) fn note_read(&self) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        self.last_read_at.store(now, Ordering::Relaxed);
    }

    pub fn last_read_at(&self) -> u64 {
        self.last_read_at.load(Ordering::Relaxed)
    }

    /// Drops at most one superseded index per call, releasing the DB lock immediately
    /// after so background maintenance stays interruptible and never blocks startup.
    pub fn drop_next_dead_index(&self) -> Result<Option<&'static str>, String> {
        let conn = self.conn.lock();
        for name in Self::DEAD_INDEXES {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    params![name],
                    |row| row.get(0),
                )
                .map_err(|e| format!("kpi ledger check dead index {name}: {e}"))?;
            if exists > 0 {
                conn.execute(&format!("DROP INDEX IF EXISTS {name}"), [])
                    .map_err(|e| format!("kpi ledger drop dead index {name}: {e}"))?;
                return Ok(Some(name));
            }
        }
        Ok(None)
    }

    pub fn prune_unread_events(&self, now_secs: u64, batch_limit: usize) -> Result<u64, String> {
        let cutoff = now_secs.saturating_sub(Self::UNREAD_COORDINATION_RETENTION_SECS);
        if cutoff == 0 || batch_limit == 0 {
            return Ok(0);
        }
        let conn = self.conn.lock();
        let deleted = conn
            .execute(
                r#"DELETE FROM kpi_events
                   WHERE id IN (
                       SELECT id FROM kpi_events
                       WHERE (plan_id IS NULL OR plan_id = ?3)
                         AND kind NOT IN ('token_usage', 'tab_created', 'quality_minus')
                         AND NOT (kind = 'bounce' AND task_id IS NOT NULL)
                         AND NOT (
                             kind = 'send'
                             AND (task_id IS NULL OR task_id = '')
                             AND LOWER(REPLACE(REPLACE(TRIM(COALESCE(role, '')), '-', '_'), ' ', '_'))
                                 IN ('orchestrator', 'general_agent', 'main')
                         )
                         AND ts < ?1
                       LIMIT ?2
                   )"#,
                params![
                    cutoff as i64,
                    batch_limit as i64,
                    identity_missing::NO_PLAN
                ],
            )
            .map_err(|e| format!("kpi ledger prune unread events: {e}"))? as u64;
        if deleted > 0 {
            self.committed();
        }
        Ok(deleted)
    }

    /// Write-once: always appends, unlike OrchestrationLedger's UPSERT-on-report.
    pub fn insert(&self, event: &KpiEventInput) -> Result<(), String> {
        let cutoff = self.cached_clean_cutoff();
        if cutoff.is_some_and(|c| event.timestamp < c) {
            return Ok(());
        }
        let conn = self.conn.lock();
        Self::insert_with(&conn, event, false, cutoff)?;
        if event.kind == KpiEventKind::TokenUsage {
            self.committed_token_usage();
        } else {
            self.committed();
        }
        Ok(())
    }

    /// A colliding `dedup_key` is a retry: coordination kinds ignore it and token usage
    /// merges into its row. Kinds that leave `dedup_key` `None` insert unconditionally.
    fn insert_with(
        conn: &Connection,
        event: &KpiEventInput,
        replace: bool,
        clean_cutoff: Option<u64>,
    ) -> Result<(), String> {
        if clean_cutoff.is_some_and(|cutoff| event.timestamp < cutoff) {
            return Ok(());
        }
        let values = "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)";
        let conflict = if replace {
            TOKEN_USAGE_REPLACE
        } else {
            TOKEN_USAGE_MERGE
        };
        let sql = if event.kind == KpiEventKind::TokenUsage {
            format!("INSERT INTO kpi_events ({EVENT_COLUMNS}) {values} {conflict}")
        } else {
            format!("INSERT OR IGNORE INTO kpi_events ({EVENT_COLUMNS}) {values}")
        };
        conn.execute(
            &sql,
            params![
                CURRENT_KPI_SCHEMA_VERSION,
                event.plan_id,
                event.task_id,
                event.tab_id,
                event.role,
                event.provider,
                event.model,
                event.timestamp as i64,
                event.kind.label(),
                event.bytes as i64,
                event.tokens.map(|t| t.input as i64),
                event.tokens.map(|t| t.uncached_input as i64),
                event.tokens.map(|t| t.output as i64),
                event.dedup_key,
                event.workspace_id,
                event.tab_kind.map(TabCreatedKind::label),
                event.team_id,
                event.effort,
                event.quota_weekly_pct,
                event.work_unit_id,
                event.duration_ms.map(|ms| ms as i64),
            ],
        )
        .map_err(|e| format!("kpi ledger insert: {}", e))?;
        Ok(())
    }

    /// One transaction for the whole batch — a burst of coordination events costs one
    /// commit, not one per event.
    pub fn insert_many(&self, events: &[KpiEventInput]) -> Result<(), String> {
        if events.is_empty() {
            return Ok(());
        }
        let cutoff = self.cached_clean_cutoff();
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .map_err(|e| format!("kpi ledger transaction: {}", e))?;
        for event in events {
            Self::insert_with(&tx, event, false, cutoff)?;
        }
        tx.commit()
            .map_err(|e| format!("kpi ledger commit: {}", e))?;
        if events.iter().any(|e| e.kind == KpiEventKind::TokenUsage) {
            self.committed_token_usage();
        } else {
            self.committed();
        }
        Ok(())
    }

    /// No pagination — small-scale inspection and tests only.
    pub fn list_all(&self) -> Result<Vec<KpiEventRecord>, String> {
        self.list_where("1 = 1", params![])
    }

    pub fn list_for_plan(&self, plan_id: &str) -> Result<Vec<KpiEventRecord>, String> {
        self.list_where("plan_id = ?1", params![plan_id])
    }

    pub fn output_tokens_for_tab(&self, tab_id: &str) -> Result<Option<u64>, String> {
        self.note_read();
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare_cached(
                "SELECT SUM(output_tokens) FROM kpi_events WHERE tab_id = ?1 AND kind = 'token_usage'",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_row(params![tab_id], |row| row.get::<_, Option<i64>>(0))
            .map(|n| n.map(|n| n.max(0) as u64))
            .map_err(|e| e.to_string())
    }

    fn list_where(
        &self,
        predicate: &str,
        query_params: &[&dyn rusqlite::ToSql],
    ) -> Result<Vec<KpiEventRecord>, String> {
        let conn = self.conn.lock();
        let sql = format!(
            r#"
            SELECT id, schema_version, plan_id, task_id, tab_id, role, provider, model,
                   ts, kind, bytes, input_tokens, uncached_input_tokens, output_tokens, dedup_key,
                   workspace_id, tab_kind,
                   team_id, effort, quota_weekly_pct, work_unit_id, duration_ms
            FROM kpi_events
            WHERE {}
            ORDER BY ts ASC, id ASC
            "#,
            predicate
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("kpi ledger list prepare: {}", e))?;
        let rows = stmt
            .query_map(query_params, Self::row_from_sql)
            .map_err(|e| format!("kpi ledger list query: {}", e))?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    }

    fn row_from_sql(r: &rusqlite::Row<'_>) -> rusqlite::Result<KpiEventRecord> {
        let kind_label: String = r.get(9)?;
        let kind = KpiEventKind::parse(&kind_label).unwrap_or(KpiEventKind::Send);
        let tokens = r
            .get::<_, Option<i64>>(11)?
            .map(|input| -> rusqlite::Result<TokenCounts> {
                Ok(TokenCounts {
                    input: input as u64,
                    uncached_input: r.get::<_, Option<i64>>(12)?.unwrap_or(0) as u64,
                    output: r.get::<_, Option<i64>>(13)?.unwrap_or(0) as u64,
                })
            })
            .transpose()?;
        Ok(KpiEventRecord {
            id: r.get(0)?,
            schema_version: r.get::<_, i64>(1)? as u32,
            plan_id: r.get(2)?,
            task_id: r.get(3)?,
            tab_id: r.get(4)?,
            role: r.get(5)?,
            provider: r.get(6)?,
            model: r.get(7)?,
            timestamp: r.get::<_, i64>(8)? as u64,
            kind,
            bytes: r.get::<_, i64>(10)? as u64,
            tokens,
            dedup_key: r.get(14)?,
            workspace_id: r.get(15)?,
            tab_kind: r
                .get::<_, Option<String>>(16)?
                .as_deref()
                .and_then(TabCreatedKind::parse),
            team_id: r.get(17)?,
            effort: r.get(18)?,
            quota_weekly_pct: r.get(19)?,
            work_unit_id: r.get(20)?,
            duration_ms: r.get::<_, Option<i64>>(21)?.map(|ms| ms.max(0) as u64),
        })
    }

    /// Kinds with zero matching events are omitted, not zero-filled.
    pub fn aggregate_by_kind(&self, plan_id: Option<&str>) -> Result<Vec<KindAggregate>, String> {
        let conn = self.conn.lock();
        let mut out = Vec::new();
        for kind in KpiEventKind::ALL {
            let sizes = Self::bytes_for_kind(&conn, kind, plan_id)?;
            if sizes.is_empty() {
                continue;
            }
            let count = sizes.len() as u64;
            let total_bytes: u64 = sizes.iter().sum();
            out.push(KindAggregate {
                kind,
                count,
                total_bytes,
                p50_bytes: percentile(&sizes, 50.0),
                p95_bytes: percentile(&sizes, 95.0),
            });
        }
        Ok(out)
    }

    fn bytes_for_kind(
        conn: &Connection,
        kind: KpiEventKind,
        plan_id: Option<&str>,
    ) -> Result<Vec<u64>, String> {
        let mut stmt = if plan_id.is_some() {
            conn.prepare(
                "SELECT bytes FROM kpi_events WHERE kind = ?1 AND plan_id = ?2 ORDER BY bytes ASC",
            )
        } else {
            conn.prepare("SELECT bytes FROM kpi_events WHERE kind = ?1 ORDER BY bytes ASC")
        }
        .map_err(|e| format!("kpi ledger aggregate prepare: {}", e))?;

        fn read_bytes_col(r: &rusqlite::Row<'_>) -> rusqlite::Result<i64> {
            r.get::<_, i64>(0)
        }
        let rows = if let Some(plan_id) = plan_id {
            stmt.query_map(params![kind.label(), plan_id], read_bytes_col)
        } else {
            stmt.query_map(params![kind.label()], read_bytes_col)
        }
        .map_err(|e| format!("kpi ledger aggregate query: {}", e))?
        .filter_map(Result::ok)
        .map(|b| b as u64)
        .collect();
        Ok(rows)
    }

    /// Machine-wide, not plan-scoped: every `token_usage` row in the ledger grouped
    /// by the provider and model recorded on it. `turns` counts the rows themselves,
    /// which for this kind is one row per usage record the provider wrote.
    pub fn aggregate_token_usage_by_provider_model(
        &self,
    ) -> Result<Vec<ProviderModelUsage>, String> {
        self.note_read();
        let generation = self.token_usage_generation.load(Ordering::SeqCst);
        if let Some((cached_gen, rows)) = self.provider_model_cache.lock().entry.as_ref() {
            if *cached_gen == generation {
                return Ok(rows.clone());
            }
        }
        let rows = {
            let conn = self.conn.lock();
            let mut stmt = conn
                .prepare_cached(
                    r#"SELECT provider,
                              CASE WHEN model_is_null = 1 THEN NULL ELSE model END,
                              turns,
                              input_tokens,
                              uncached_input_tokens,
                              output_tokens
                       FROM kpi_provider_model_totals
                       WHERE turns > 0
                       ORDER BY input_tokens + output_tokens DESC,
                                provider ASC"#,
                )
                .map_err(|e| format!("kpi ledger provider/model prepare: {}", e))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ProviderModelUsage {
                        provider: r.get(0)?,
                        model: r.get::<_, Option<String>>(1)?,
                        turns: r.get::<_, i64>(2)?.max(0) as u64,
                        input_tokens: r.get::<_, i64>(3)?.max(0) as u64,
                        uncached_input_tokens: r.get::<_, i64>(4)?.max(0) as u64,
                        output_tokens: r.get::<_, i64>(5)?.max(0) as u64,
                    })
                })
                .map_err(|e| format!("kpi ledger provider/model query: {}", e))?
                .filter_map(Result::ok)
                .collect::<Vec<_>>();
            rows
        };
        let mut cache = self.provider_model_cache.lock();
        cache.reads += 1;
        cache.entry = Some((generation, rows.clone()));
        Ok(rows)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn provider_model_reads(&self) -> u64 {
        self.provider_model_cache.lock().reads
    }

    pub fn aggregate_for_plan(&self, plan_id: &str) -> Result<Option<PlanAggregate>, String> {
        self.note_read();
        let conn = self.conn.lock();
        conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN input_tokens IS NULL THEN bytes END), 0),
             COUNT(input_tokens), COALESCE(SUM(input_tokens), 0),
             COALESCE(SUM(uncached_input_tokens), 0), COALESCE(SUM(output_tokens), 0)
             FROM kpi_events WHERE plan_id = ?1 AND kind != 'tab_created'",
            params![plan_id],
            |r| {
                Ok(PlanAggregate {
                    plan_id: Some(plan_id.to_string()),
                    count: r.get::<_, i64>(0)? as u64,
                    total_bytes: r.get::<_, i64>(1)? as u64,
                    turns: r.get::<_, i64>(2)? as u64,
                    input_tokens: r.get::<_, i64>(3)? as u64,
                    uncached_input_tokens: r.get::<_, i64>(4)? as u64,
                    output_tokens: r.get::<_, i64>(5)? as u64,
                })
            },
        )
        .map(|row| (row.count > 0).then_some(row))
        .map_err(|e| format!("kpi ledger plan aggregate: {e}"))
    }

    /// Tab creation is not plan activity, so it never enters a plan bucket.
    pub fn aggregate_by_plan(&self) -> Result<Vec<PlanAggregate>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                // Token rows store their token total in `bytes`; only message payloads are bytes.
                r#"SELECT plan_id, COUNT(*),
                          COALESCE(SUM(CASE WHEN input_tokens IS NULL THEN bytes END), 0),
                          COUNT(input_tokens),
                          COALESCE(SUM(input_tokens), 0),
                          COALESCE(SUM(uncached_input_tokens), 0),
                          COALESCE(SUM(output_tokens), 0)
                   FROM kpi_events WHERE kind != ?1 GROUP BY plan_id"#,
            )
            .map_err(|e| format!("kpi ledger plan aggregate prepare: {}", e))?;
        let rows = stmt
            .query_map(params![KpiEventKind::TabCreated.label()], |r| {
                Ok(PlanAggregate {
                    plan_id: r.get(0)?,
                    count: r.get::<_, i64>(1)? as u64,
                    total_bytes: r.get::<_, i64>(2)? as u64,
                    turns: r.get::<_, i64>(3)? as u64,
                    input_tokens: r.get::<_, i64>(4)? as u64,
                    uncached_input_tokens: r.get::<_, i64>(5)? as u64,
                    output_tokens: r.get::<_, i64>(6)? as u64,
                })
            })
            .map_err(|e| format!("kpi ledger plan aggregate query: {}", e))?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    }
}

/// Nearest-rank percentile; caller must pre-sort ascending. Empty input returns 0.
fn percentile(sorted_ascending: &[u64], p: f64) -> u64 {
    if sorted_ascending.is_empty() {
        return 0;
    }
    let n = sorted_ascending.len();
    let rank = ((p / 100.0) * n as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(n - 1);
    sorted_ascending[idx]
}

pub fn kpi_ledger_enabled(config: &crate::config::schema::AppConfig) -> bool {
    config.kpi.enabled
}

#[cfg(test)]
mod tests;
