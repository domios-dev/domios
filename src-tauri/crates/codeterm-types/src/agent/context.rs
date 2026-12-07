use serde::{Deserialize, Serialize};
use ts_rs::TS;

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
}

impl TurnContext {
    pub fn valid(&self) -> bool {
        self.used_tokens <= 10_000_000
            && self.window_tokens <= 10_000_000
            && self
                .compaction_threshold_tokens
                .is_none_or(|threshold| threshold > 0 && threshold <= 10_000_000)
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
