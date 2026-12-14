//! Why no account can start a tab. The typed form travels through string error channels as
//! `<readable text> provider_account_refusal: <json>`, and each API boundary decodes it.

use serde::{Deserialize, Serialize};

const MARKER: &str = "provider_account_refusal: ";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code")]
pub enum RefusalReason {
    #[serde(rename = "provider_signed_out")]
    SignedOut,
    #[serde(rename = "provider_at_limit")]
    AtLimit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resets_at_ms: Option<u64>,
    },
    #[serde(rename = "provider_account_removing")]
    Removing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountRefusal {
    #[serde(flatten)]
    pub reason: RefusalReason,
    pub provider: String,
    pub provider_name: String,
    /// The account the next step applies to.
    pub account_id: String,
}

/// Picks the reason with a next step: sign in, else wait for the earliest reset, else removal.
pub(super) fn decide<'a>(
    blocked: impl IntoIterator<Item = (&'a str, RefusalReason)>,
) -> Option<(&'a str, RefusalReason)> {
    blocked.into_iter().min_by_key(|(_, reason)| match reason {
        RefusalReason::SignedOut => (0, 0),
        RefusalReason::AtLimit { resets_at_ms } => (1, resets_at_ms.unwrap_or(u64::MAX)),
        RefusalReason::Removing => (2, 0),
    })
}

impl AccountRefusal {
    pub fn message(&self) -> String {
        let name = &self.provider_name;
        match &self.reason {
            RefusalReason::SignedOut => format!("{name} is signed out."),
            RefusalReason::AtLimit { resets_at_ms } => {
                let reset = resets_at_ms
                    .and_then(|at| i64::try_from(at).ok())
                    .and_then(chrono::DateTime::from_timestamp_millis)
                    .map(|at| format!(" It resets at {}.", at.format("%Y-%m-%d %H:%M UTC")))
                    .unwrap_or_default();
                format!("{name} has reached its account limit.{reset}")
            }
            RefusalReason::Removing => format!("This {name} account is being removed."),
        }
    }

    pub fn hint(&self) -> String {
        let name = &self.provider_name;
        match self.reason {
            RefusalReason::SignedOut => format!(
                "sign in to {name} on that machine with its own CLI or in a {name} tab, then start the tab again"
            ),
            RefusalReason::AtLimit { .. } => format!(
                "wait for the limit to reset, use another {name} account, or start a different harness"
            ),
            RefusalReason::Removing => format!(
                "use another {name} account, or wait until the removal finishes"
            ),
        }
    }

    /// Error fields for a structured boundary; `message` may add context around the refusal.
    pub fn data(&self, message: &str) -> serde_json::Value {
        let mut data = serde_json::to_value(self).unwrap_or_default();
        data["message"] = message.into();
        data["hint"] = self.hint().into();
        data["retry_hint"] = self.hint().into();
        data
    }

    pub fn error_message(&self) -> String {
        format!(
            "{} {MARKER}{}",
            self.message(),
            serde_json::to_string(self).unwrap_or_default()
        )
    }

    /// The refusal and the readable text around it, when a wrapped error carries one.
    pub fn from_error_message(message: &str) -> Option<(Self, String)> {
        let (before, rest) = message.split_once(MARKER)?;
        let mut values = serde_json::Deserializer::from_str(rest).into_iter::<Self>();
        let refusal = values.next()?.ok()?;
        let after = &rest[values.byte_offset()..];
        Some((refusal, format!("{}{after}", before.trim_end())))
    }
}

/// The text to record or log where nothing decodes the typed form.
pub fn readable(message: String) -> String {
    match AccountRefusal::from_error_message(&message) {
        Some((_, text)) => text,
        None => message,
    }
}

#[cfg(test)]
mod tests;
