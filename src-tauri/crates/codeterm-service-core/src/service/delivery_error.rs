use axum::http::StatusCode;

use crate::multiplexer::types::PendingDeliveryState;
use crate::service::inject_verify::InjectionError;

/// Who initiated a send. User-origin agent sends use the durable user queue;
/// programmatic agent-to-agent / mesh / CLI sends keep typed outcomes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOrigin {
    User,
    Programmatic,
}

/// Byte bound for a single programmatic send payload (16MB).
pub const PROGRAMMATIC_SEND_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Pre-write refusal of an over-bound programmatic payload. Raised at the
/// public callers before any delivery machinery runs — nothing was written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PayloadTooLarge {
    pub tab: String,
    pub payload_bytes: usize,
    pub max_bytes: usize,
}

impl PayloadTooLarge {
    pub fn code(&self) -> &'static str {
        "payload_too_large"
    }

    pub fn ledger_message(&self) -> String {
        format!("{}: {self}", self.code())
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "ok": false,
            "error": {
                "code": self.code(),
                "tab": self.tab,
                "bytes_written": false,
                "payload_bytes": self.payload_bytes,
                "max_bytes": self.max_bytes,
                "message": self.to_string(),
            }
        })
    }
}

impl std::fmt::Display for PayloadTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Tab {} refused programmatic payload of {} bytes (max {}); nothing written",
            self.tab, self.payload_bytes, self.max_bytes
        )
    }
}

impl std::error::Error for PayloadTooLarge {}

/// Refuse an over-bound programmatic payload before any delivery machinery
/// runs. User-origin sends are exempt; the check is byte length only.
pub fn preflight_payload_size(
    tab: &str,
    origin: SendOrigin,
    payload_bytes: usize,
) -> Result<(), PayloadTooLarge> {
    if origin == SendOrigin::Programmatic && payload_bytes > PROGRAMMATIC_SEND_MAX_BYTES {
        return Err(PayloadTooLarge {
            tab: tab.to_string(),
            payload_bytes,
            max_bytes: PROGRAMMATIC_SEND_MAX_BYTES,
        });
    }
    Ok(())
}

/// Structured outcome of a tab delivery, carried verbatim across the mesh relay
/// boundary. The `bytes_written` flag is the load-bearing part: a caller may
/// never be told "not found" for a tab that already holds the text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryError {
    /// Target tab does not resolve on this host. Nothing was written.
    TabNotReachableOnPeer { tab: String },
    /// Target tab resolved but refused the write (booting agent, live TUI).
    /// Preflight refusal — nothing was written.
    TabBusyRefused { tab: String, detail: String },
    /// Tab resolved but has no usable PTY. Nothing was written.
    PtyUnavailable { tab: String, detail: String },
    /// Bytes reached the PTY but submission was never confirmed. The text may be
    /// parked in the composer — the only variant that admits a partial write.
    SubmitUnconfirmed { tab: String, detail: String },
    /// Tab, its workspace, or its Team is locked above the plan limit. Nothing was written.
    PlanLimitLocked { tab: String, detail: String },
    /// Cloud peer is draining or sleeping before any byte was written.
    MachineSleeping { tab: String, detail: String },
}

impl DeliveryError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TabNotReachableOnPeer { .. } => "tab_not_reachable_on_peer",
            Self::TabBusyRefused { detail, .. } if detail.starts_with("concierge_read_only:") => {
                "concierge_read_only"
            }
            Self::TabBusyRefused { detail, .. }
                if detail.starts_with(crate::service::message_limit::PAYLOAD_TOO_LARGE_PREFIX) =>
            {
                "payload_too_large"
            }
            Self::TabBusyRefused { .. } => "tab_busy_refused",
            Self::PtyUnavailable { .. } => "pty_unavailable",
            Self::SubmitUnconfirmed { .. } => "submit_unconfirmed",
            Self::PlanLimitLocked { .. } => crate::service::billing::PLAN_LIMIT_LOCKED,
            Self::MachineSleeping { .. } => "machine_sleeping",
        }
    }

    /// True only when the PTY may already hold the payload.
    pub fn bytes_written(&self) -> bool {
        matches!(self, Self::SubmitUnconfirmed { .. })
    }

    /// Whether a send of this origin may surface this outcome as a user-facing
    /// refusal. A USER send never does (always-deliver); a programmatic send
    /// keeps the honest split — a pre-write refusal fails, a submit is unknown.
    pub fn surfaces_as_failure(&self, origin: SendOrigin) -> bool {
        if matches!(self, Self::PlanLimitLocked { .. }) || self.code() == "payload_too_large" {
            return true;
        }
        match origin {
            SendOrigin::User => false,
            SendOrigin::Programmatic => !self.bytes_written(),
        }
    }

    /// Collapse this outcome to what a send of `origin` may surface. `Ok` means
    /// no user-facing refusal (pending-until-link / unconfirmed); the payload is
    /// still written at most once upstream — this never re-writes it.
    pub fn into_surfaced(self, origin: SendOrigin) -> Result<(), Self> {
        if self.surfaces_as_failure(origin) {
            Err(self)
        } else {
            Ok(())
        }
    }

    pub fn delivery_state(&self) -> PendingDeliveryState {
        match self {
            Self::SubmitUnconfirmed { .. } => PendingDeliveryState::Unconfirmed,
            Self::TabNotReachableOnPeer { .. }
            | Self::TabBusyRefused { .. }
            | Self::PtyUnavailable { .. }
            | Self::PlanLimitLocked { .. }
            | Self::MachineSleeping { .. } => PendingDeliveryState::Pending,
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            Self::TabNotReachableOnPeer { .. } => StatusCode::NOT_FOUND,
            Self::TabBusyRefused { detail, .. }
                if detail.starts_with(crate::service::message_limit::PAYLOAD_TOO_LARGE_PREFIX) =>
            {
                StatusCode::PAYLOAD_TOO_LARGE
            }
            Self::TabBusyRefused { .. } => StatusCode::CONFLICT,
            Self::PtyUnavailable { .. } | Self::MachineSleeping { .. } => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            Self::SubmitUnconfirmed { .. } => StatusCode::BAD_GATEWAY,
            Self::PlanLimitLocked { .. } => StatusCode::FORBIDDEN,
        }
    }

    pub fn tab(&self) -> &str {
        match self {
            Self::TabNotReachableOnPeer { tab }
            | Self::TabBusyRefused { tab, .. }
            | Self::PtyUnavailable { tab, .. }
            | Self::SubmitUnconfirmed { tab, .. }
            | Self::PlanLimitLocked { tab, .. }
            | Self::MachineSleeping { tab, .. } => tab,
        }
    }

    fn detail(&self) -> &str {
        match self {
            Self::TabNotReachableOnPeer { .. } => "",
            Self::TabBusyRefused { detail, .. }
            | Self::PtyUnavailable { detail, .. }
            | Self::SubmitUnconfirmed { detail, .. }
            | Self::PlanLimitLocked { detail, .. }
            | Self::MachineSleeping { detail, .. } => detail,
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "ok": false,
            "error": {
                "code": self.code(),
                "tab": self.tab(),
                "bytes_written": self.bytes_written(),
                "delivery_state": if matches!(self, Self::PlanLimitLocked { .. }) || self.code() == "payload_too_large" { serde_json::json!("refused") } else { serde_json::json!(self.delivery_state()) },
                "detail": self.detail(),
                "message": self.to_string(),
            }
        })
    }

    pub fn ledger_message(&self) -> String {
        format!("{}: {self}", self.code())
    }

    pub fn into_rejection(self) -> axum::response::Response {
        use axum::response::IntoResponse;
        (self.status(), axum::Json(self.to_json())).into_response()
    }

    /// Classify a flattened delivery failure. Explicit pre-write messages keep
    /// their zero-byte type; unknown failures remain submit uncertainty.
    pub fn from_opaque(tab: &str, detail: impl Into<String>) -> Self {
        let detail = detail.into();
        if detail.starts_with("concierge_read_only:")
            || detail.starts_with(crate::service::message_limit::PAYLOAD_TOO_LARGE_PREFIX)
        {
            return Self::TabBusyRefused {
                tab: tab.to_string(),
                detail,
            };
        }
        if detail.starts_with(crate::service::billing::PLAN_LIMIT_LOCKED) {
            return Self::PlanLimitLocked {
                tab: tab.to_string(),
                detail,
            };
        }
        if detail.starts_with("submit_unconfirmed:") {
            return Self::SubmitUnconfirmed {
                tab: tab.to_string(),
                detail,
            };
        }
        if let Some(refusal) = detail.strip_prefix("tab_busy_refused:") {
            let lead = format!("Tab {tab} refused delivery (nothing written): ");
            let refusal = refusal.trim_start();
            return Self::TabBusyRefused {
                tab: tab.to_string(),
                detail: refusal.strip_prefix(&lead).unwrap_or(refusal).to_string(),
            };
        }
        if detail.starts_with("pty_unavailable:") {
            return Self::PtyUnavailable {
                tab: tab.to_string(),
                detail,
            };
        }
        if detail.starts_with("machine_sleeping:") {
            return Self::MachineSleeping {
                tab: tab.to_string(),
                detail,
            };
        }
        Self::SubmitUnconfirmed {
            tab: tab.to_string(),
            detail,
        }
    }

    pub fn from_injection(tab: &str, err: InjectionError) -> Self {
        let tab = tab.to_string();
        let detail = err.to_string();
        match err {
            // Verification gates that run BEFORE the paste — nothing was written.
            InjectionError::PromptNeverReady { .. }
            | InjectionError::WriteQueueFull { .. }
            | InjectionError::AgentTuiPresent { .. }
            | InjectionError::AgentInputUnavailable { .. } => Self::TabBusyRefused { tab, detail },
            InjectionError::PtyClosed { .. } => Self::PtyUnavailable { tab, detail },
            // Both fire only after the paste reached the PTY.
            InjectionError::EchoMismatch { .. } | InjectionError::SubmitNeverConfirmed { .. } => {
                Self::SubmitUnconfirmed { tab, detail }
            }
        }
    }
}

impl std::fmt::Display for DeliveryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TabNotReachableOnPeer { tab } => {
                write!(f, "Tab {tab} does not resolve on this peer")
            }
            Self::TabBusyRefused { tab, detail } => {
                if let Some(reason) =
                    detail.strip_prefix(crate::service::message_limit::PAYLOAD_TOO_LARGE_PREFIX)
                {
                    f.write_str(reason.trim_start())
                } else {
                    write!(f, "Tab {tab} refused delivery (nothing written): {detail}")
                }
            }
            Self::PtyUnavailable { tab, detail } => {
                write!(f, "Tab {tab} has no usable PTY: {detail}")
            }
            Self::SubmitUnconfirmed { tab, detail } => {
                write!(
                    f,
                    "Tab {tab} received the text but never confirmed submission: {detail}"
                )
            }
            Self::PlanLimitLocked { detail, .. } => f.write_str(detail),
            Self::MachineSleeping { tab, detail } => {
                write!(
                    f,
                    "Tab {tab} is on a draining or sleeping cloud machine (nothing written): {detail}"
                )
            }
        }
    }
}

impl std::error::Error for DeliveryError {}

#[cfg(test)]
mod tests;
