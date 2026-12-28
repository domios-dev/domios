pub use codeterm_wire::api_contracts::DelayedMessageState;
pub use codeterm_wire::delayed::{DelayedMessage, DelayedMessageView};

/// Who queued a reminder, resolved from the caller tab at enqueue time.
#[derive(Debug, Default, Clone)]
pub struct ReminderCreator {
    pub tab: Option<String>,
    pub label: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DelayedClaim {
    pub message_id: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub tick_index: u64,
    pub scheduled_at_ms: u64,
    pub delivery_key: String,
}

impl DelayedClaim {
    pub(crate) fn for_message(message: &DelayedMessage) -> Self {
        Self {
            message_id: message.id.clone(),
            tick_index: message.tick_index,
            scheduled_at_ms: message.scheduled_at_ms,
            delivery_key: if let Some(incarnation) = &message.admission_incarnation {
                format!(
                    "{}:attempt:{incarnation}:tick:{}",
                    message.id, message.tick_index
                )
            } else if message.recurrence.is_some() {
                format!("{}:tick:{}", message.id, message.tick_index)
            } else {
                message.id.clone()
            },
        }
    }
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}
