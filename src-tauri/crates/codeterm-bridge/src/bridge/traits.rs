//! Messaging service trait and shared types.

/// Content types for outbound messages.
#[derive(Debug, Clone)]
pub enum OutboundContent {
    Text {
        text: String,
    },
    Photo {
        file: String,
        caption: Option<String>,
    },
    Document {
        file: String,
        caption: Option<String>,
        filename: Option<String>,
    },
    Voice {
        file: String,
        caption: Option<String>,
    },
    Animation {
        file: String,
        caption: Option<String>,
    },
    Video {
        file: String,
        caption: Option<String>,
    },
    Sticker {
        file: String,
    },
}

/// An attachment received from a messaging service (downloaded to local disk).
#[derive(Debug, Clone)]
pub struct InboundAttachment {
    /// Local file path where the attachment is saved.
    pub path: String,
    /// Content type: "photo", "document", "voice", "video", "animation", "sticker".
    pub kind: String,
    /// Original filename (if available).
    pub filename: Option<String>,
    /// MIME type (if available).
    pub mime_type: Option<String>,
}

/// A button in an inline keyboard row.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct InlineButton {
    /// Button label text.
    pub text: String,
    /// Callback data sent back when pressed.
    /// Accepts "data" from CLI/API input, serializes as "callback_data" for Telegram.
    #[serde(
        alias = "data",
        rename = "callback_data",
        skip_serializing_if = "Option::is_none"
    )]
    pub data: Option<String>,
    /// URL to open when pressed (instead of callback).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Inline keyboard: rows of buttons.
pub type InlineKeyboard = Vec<Vec<InlineButton>>;

#[derive(Debug, Clone)]
pub struct InboundMessage {
    pub service: String,
    pub user_id: i64,
    pub user_name: String,
    pub text: String,
    pub attachments: Vec<InboundAttachment>,
    /// Telegram message_id (for reactions, replies).
    pub message_id: Option<i64>,
    /// Telegram `edit_date` when an edited update arrives with an existing `message_id`.
    pub edit_date: Option<i64>,
    /// All `(message_id, edit_date)` identities in a debounced/merged group.
    /// Empty for a single unmerged message (falls back to `(message_id, edit_date)`).
    pub message_ids: Vec<(i64, Option<i64>)>,
    /// The opaque payload of a tapped inline button, when this arrived as one.
    /// Never the visible text: what the daemon reads back is the token it sent.
    pub callback_data: Option<String>,
    pub reply_ctx: ReplyContext,
}

impl InboundMessage {
    /// Stable idempotency token from raw channel metadata (service, chat, thread,
    /// every message id and edit_date in the group), independent of transcription
    /// or downloaded attachment paths. Returns `None` when no message id exists.
    pub fn delivery_token(&self) -> Option<String> {
        if self.callback_data.is_some() {
            return None;
        }
        let ids: Vec<(i64, Option<i64>)> = if !self.message_ids.is_empty() {
            self.message_ids.clone()
        } else if let Some(id) = self.message_id {
            vec![(id, self.edit_date)]
        } else {
            return None;
        };
        let ReplyContext::Telegram {
            chat_id, thread_id, ..
        } = &self.reply_ctx;
        let thread = thread_id
            .as_ref()
            .map(|id| id.to_string())
            .unwrap_or_else(|| "root".into());
        let parts: Vec<String> = ids
            .into_iter()
            .map(|(id, edit)| match edit {
                Some(ts) => format!("{id}@{ts}"),
                None => id.to_string(),
            })
            .collect();
        Some(format!(
            "bridge:{}:{}:{}:{}",
            self.service,
            chat_id,
            thread,
            parts.join(",")
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplyContext {
    Telegram {
        chat_id: i64,
        /// Forum topic the message was posted in; `None` is the main chat or general topic.
        thread_id: Option<i64>,
        /// The message this one explicitly replies to.
        reply_to_message_id: Option<i64>,
    },
}

pub trait MessagingService: Send + 'static {
    fn id(&self) -> &str;
    fn start(
        self: Box<Self>,
        tx: tokio::sync::mpsc::Sender<InboundMessage>,
        cancel: std::sync::Arc<tokio::sync::Notify>,
        status: std::sync::Arc<dyn crate::bridge::supervisor::BridgeStatusSink>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;
}

/// Caller buttons cannot impersonate notification answers, including tokens decode would trim.
pub fn validate_caller_buttons(buttons: Option<&InlineKeyboard>) -> Result<(), &'static str> {
    if buttons.into_iter().flatten().flatten().any(|button| {
        button
            .data
            .as_deref()
            .is_some_and(|data| data.trim_start().starts_with("na:"))
    }) {
        return Err("Notification answer button data is reserved");
    }
    Ok(())
}
