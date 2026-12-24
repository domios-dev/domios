use std::collections::HashSet;

use serde::{Deserialize, Serialize};

const MAX_SIGNAL_HINTS: usize = 2;
const MAX_ID_BYTES: usize = 32;

/// A tip the plugin asks the host to attach beside work signals. Two plugin settings drive it
/// (an on/off toggle and the tip text); the host renders and delivers it, never the plugin VM.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SignalHintDecl {
    pub id: String,
    /// Boolean settings key; off means no hint, absent and schema-default absent means on.
    pub enabled_setting: String,
    /// String settings key holding the hint template; blank means no hint.
    pub text_setting: String,
}

impl SignalHintDecl {
    pub fn validate_all(hints: &[SignalHintDecl]) -> Result<(), String> {
        if hints.len() > MAX_SIGNAL_HINTS {
            return Err(format!("at most {MAX_SIGNAL_HINTS} signal hints"));
        }
        let mut seen = HashSet::new();
        for hint in hints {
            hint.validate()?;
            if !seen.insert(hint.id.as_str()) {
                return Err(format!("duplicate signal hint '{}'", hint.id));
            }
        }
        Ok(())
    }

    fn validate(&self) -> Result<(), String> {
        let id_ok = !self.id.is_empty()
            && self.id.len() <= MAX_ID_BYTES
            && !self.id.starts_with('-')
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !id_ok {
            return Err(format!(
                "signal hint id '{}' must be 1-{MAX_ID_BYTES} lowercase letters, digits or '-'",
                self.id
            ));
        }
        if self.enabled_setting.is_empty() || self.text_setting.is_empty() {
            return Err(format!("signal hint '{}' needs both setting keys", self.id));
        }
        Ok(())
    }
}
