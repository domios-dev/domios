//! QA fault injection: debug builds can make one tab's next recovery fail with a typed cause.

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ForcedRecoveryCause {
    SpawnFailed,
    SessionRefused,
    ReadinessDeadline,
}

#[cfg(debug_assertions)]
impl ForcedRecoveryCause {
    fn reason(self) -> &'static str {
        match self {
            Self::SpawnFailed => "forced_recovery_failure: spawn_failed",
            Self::SessionRefused => "forced_recovery_failure: session_refused",
            Self::ReadinessDeadline => "forced_recovery_failure: readiness_deadline",
        }
    }
}

#[cfg(debug_assertions)]
static ARMED: std::sync::LazyLock<
    parking_lot::Mutex<std::collections::HashMap<String, ForcedRecoveryCause>>,
> = std::sync::LazyLock::new(Default::default);

/// Fails the tab's next restart or resume once.
#[cfg(debug_assertions)]
pub fn arm(tab_id: &str, cause: ForcedRecoveryCause) {
    ARMED.lock().insert(tab_id.to_string(), cause);
}

#[cfg(debug_assertions)]
pub fn take(tab_id: &str) -> Option<String> {
    ARMED
        .lock()
        .remove(tab_id)
        .map(|cause| cause.reason().to_string())
}

#[cfg(not(debug_assertions))]
pub fn take(_tab_id: &str) -> Option<String> {
    None
}
