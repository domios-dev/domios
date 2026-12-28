use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ContextObservation {
    /// Zero means a historical source supplied no observation time.
    pub captured_at_ms: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub last_known: bool,
    pub provider: String,
    pub account: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub account_namespace: Option<String>,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TurnContext {
    pub used_tokens: u64,
    pub window_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub compaction_threshold_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tokens_per_sec: Option<f64>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub observation: Option<ContextObservation>,
}

impl TurnContext {
    pub fn valid(&self) -> bool {
        self.used_tokens <= 10_000_000
            && self.window_tokens <= 10_000_000
            && self
                .compaction_threshold_tokens
                .is_none_or(|threshold| threshold <= 10_000_000)
            && self
                .cost_usd
                .is_none_or(|cost| cost.is_finite() && (0.0..=1_000_000.0).contains(&cost))
            && self
                .tokens_per_sec
                .is_none_or(|rate| rate.is_finite() && (0.0..=100_000.0).contains(&rate))
            && !self.source.is_empty()
            && self.source.len() <= 64
            && self
                .source
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    }
}
