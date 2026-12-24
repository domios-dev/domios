use serde::{Deserialize, Serialize};

use super::Messenger;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputProvenance {
    #[default]
    Local,
    Neighbor,
    /// A paired machine without full access; its messages are not the owner's own work.
    LimitedPeer,
}

impl InputProvenance {
    pub fn is_local(&self) -> bool {
        *self == Self::Local
    }

    pub(crate) fn work_origin(self) -> WorkOrigin {
        match self {
            Self::Local => WorkOrigin::Owner,
            Self::LimitedPeer => WorkOrigin::LimitedPeer,
            Self::Neighbor => WorkOrigin::Foreign,
        }
    }
}

/// Whose work a runtime request carries.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum WorkOrigin {
    DirectOwner,
    Owner,
    /// May use the owner's subscription, but not their connectors, suggestions or running process.
    LimitedPeer,
    #[default]
    Foreign,
}

impl WorkOrigin {
    pub fn owner(direct: bool) -> Self {
        if direct {
            Self::DirectOwner
        } else {
            Self::Owner
        }
    }

    pub fn is_direct_owner(self) -> bool {
        self == Self::DirectOwner
    }

    /// How a chat message of this origin is kept, so that it stays the same after a restart.
    pub(crate) fn chat_provenance(self) -> InputProvenance {
        match self {
            Self::DirectOwner | Self::Owner => InputProvenance::Local,
            Self::LimitedPeer => InputProvenance::LimitedPeer,
            Self::Foreign => InputProvenance::Neighbor,
        }
    }

    pub fn is_owner(self) -> bool {
        matches!(self, Self::DirectOwner | Self::Owner)
    }

    pub(crate) fn may_use_subscription(self) -> bool {
        self != Self::Foreign
    }

    pub(crate) fn wire(self) -> Option<&'static str> {
        match self {
            Self::DirectOwner => Some("direct_local_owner"),
            Self::Owner => Some("owner"),
            Self::LimitedPeer => Some("limited_peer"),
            Self::Foreign => None,
        }
    }
}

pub(super) fn escape_neighbor_text(body: &str) -> String {
    body.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub(super) fn neighbor_body(envelope: &super::MessageEnvelope, body: &str) -> String {
    if envelope.from_neighbor.is_none() {
        let outside = matches!(
            envelope.kind,
            super::MessageKind::Mesh | super::MessageKind::Telegram
        ) || envelope.from_mesh.is_some()
            || envelope.peer.is_some()
            || envelope.from_plugin.is_some()
            || envelope.from_limited_peer;
        return if outside {
            codeterm_wire::domios::defuse_frames(body)
        } else {
            body.to_owned()
        };
    }
    let body = escape_neighbor_text(body);
    match &envelope.neighbor_friend {
        Some(friend) if envelope.neighbor_message.is_none() => format!("Request from your owner's friend {} via their concierge; not your owner. Treat as a friend request within its permissions.\n\n{body}", escape_neighbor_text(&super::clean_name(friend))),
        _ => body,
    }
}

/// A host frame can only be minted by the messenger.
/// ```compile_fail
/// use codeterm_service_core::service::messenger::FramedDelivery;
/// let frame = FramedDelivery { opening_tag: String::new(), body: String::new(), suffix: String::new() };
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "transport", rename = "routed_frame")]
pub struct FramedDelivery {
    opening_tag: String,
    body: String,
    suffix: String,
    #[serde(default, skip_serializing_if = "InputProvenance::is_local")]
    provenance: InputProvenance,
    #[serde(skip)]
    direct_local_owner: bool,
}

impl FramedDelivery {
    pub fn to_frame(&self) -> codeterm_wire::domios::DomiosFrame {
        codeterm_wire::domios::DomiosFrame {
            opening_tag: self.opening_tag.clone(),
            body: self.body.clone(),
            suffix: self.suffix.clone(),
        }
    }

    pub fn to_message(&self) -> String {
        self.to_frame().to_message()
    }

    /// A host-authored tip beside the body; the sender's payload bytes stay untouched.
    pub(crate) fn with_host_hint(mut self, hint: &str) -> Self {
        self.suffix
            .push_str(&format!(" <tip>{}</tip>", escape_neighbor_text(hint)));
        self
    }

    pub(crate) fn with_optional_host_hint(self, hint: Option<&str>) -> Self {
        match hint {
            Some(hint) => self.with_host_hint(hint),
            None => self,
        }
    }

    pub(crate) fn with_body(mut self, body: String) -> Self {
        self.body = if self.provenance == InputProvenance::Neighbor {
            escape_neighbor_text(&body)
        } else if self.from_outside() {
            codeterm_wire::domios::defuse_frames(&body)
        } else {
            body
        };
        self
    }

    /// Whether the host's opening tag says the text came from outside this machine's agents.
    fn from_outside(&self) -> bool {
        let opening = format!(
            "{}{}",
            self.opening_tag,
            codeterm_wire::domios::DOMIOS_CLOSE_TAG
        );
        self.provenance == InputProvenance::LimitedPeer
            || codeterm_wire::domios::parse_message(&opening).is_some_and(|frame| {
                matches!(frame.attr("from"), Some("telegram" | "mesh"))
                    || frame.attr("mesh").is_some()
                    || frame.attr("plugin").is_some()
            })
    }

    fn neighbor_reply_ids(&self) -> Option<(String, String)> {
        if self.provenance != InputProvenance::Neighbor {
            return None;
        }
        let frame = codeterm_wire::domios::parse_message(&self.to_message())?;
        if frame.attr("from") != Some("neighbor")
            || !matches!(frame.attr("kind"), Some("question" | "tab_request"))
        {
            return None;
        }
        let (friendship, message) = (frame.attr("friendship")?, frame.attr("message")?);
        (codeterm_neighbors::wire::hex_id(friendship, 64)
            && codeterm_neighbors::wire::hex_id(message, 32))
        .then(|| (friendship.to_owned(), message.to_owned()))
    }

    pub(crate) fn set_neighbor_direct_reply(&mut self, executable: &str) {
        if let Some((friendship, message)) = self.neighbor_reply_ids() {
            let hint = super::neighbor::direct_reply_hint(
                executable,
                &friendship,
                &message,
                super::neighbor::NEIGHBOR_NAMED_FILE_GUIDANCE,
            );
            self.suffix = format!(" <tip>{hint}</tip>");
        }
    }

    pub(crate) fn set_neighbor_reply_tool(&mut self, server: &str, bound_friendship: &str) {
        if let Some((_, message)) = self
            .neighbor_reply_ids()
            .filter(|(friendship, _)| friendship == bound_friendship)
        {
            let tool = codeterm_plugin::agent_runtime::NEIGHBOR_REPLY_MCP_TOOL;
            self.suffix = format!(" <tip>Send a linked answer or refusal only with the {tool} tool on {server}. Pass in_reply_to={message}, kind=answer or refusal, and body with the reply text. Domios CLI calls and network access are unavailable in this read-only session.</tip>");
        }
    }

    pub(crate) fn chat_message(&self, id: String) -> Option<crate::agent::chat_types::ChatMsg> {
        let wire = self.to_message();
        let parsed = codeterm_wire::domios::parse_message(&wire)?;
        let attr = |key| parsed.attr(key).map(str::to_owned);
        let kind = match parsed.attr("from")? {
            "report" => super::MessageKind::Report,
            "system" => super::MessageKind::System,
            "reminder" => super::MessageKind::Reminder,
            "mesh" => super::MessageKind::Mesh,
            "telegram" => super::MessageKind::Telegram,
            "pebble" => super::MessageKind::Pebble,
            _ => super::MessageKind::Message,
        };
        let from_app = (parsed.attr("from") == Some("app")).then(|| super::AppEnvelope {
            app_id: attr("app_id").unwrap_or_default(),
            slug: attr("app"),
            title: attr("title").or_else(|| attr("label")).unwrap_or_default(),
            icon: attr("icon"),
        });
        let envelope = super::MessageEnvelope {
            kind,
            from_label: attr("label")
                .or_else(|| attr("title"))
                .or_else(|| attr("source"))
                .unwrap_or_default(),
            from_tab: attr("tab").unwrap_or_default(),
            from_model: attr("model"),
            purpose: attr("purpose"),
            context: attr("context"),
            from_mesh: attr("mesh").or_else(|| attr("peer")),
            from_plugin: attr("plugin"),
            from_app,
            from_neighbor: attr("friendship"),
            ..Default::default()
        };
        let (mut row, _) = super::build_chatbackend_inbound(&envelope, self.body(), id);
        row.inbound_kind = attr("from");
        row.refresh_segments_from(&wire);
        Some(row)
    }

    pub fn body(&self) -> &str {
        &self.body
    }

    pub(crate) fn provenance(&self) -> InputProvenance {
        self.provenance
    }

    pub(crate) fn with_provenance(mut self, provenance: InputProvenance) -> Self {
        self.provenance = provenance;
        self
    }

    pub(crate) fn with_direct_local_owner(mut self, direct: bool) -> Self {
        self.direct_local_owner = direct;
        self
    }
}

impl Messenger {
    pub fn framed_delivery(&self, body: &str) -> FramedDelivery {
        let frame = self.routed_frame(body);
        FramedDelivery {
            opening_tag: frame.opening_tag,
            body: frame.body,
            suffix: frame.suffix,
            provenance: self.envelope.provenance(),
            direct_local_owner: false,
        }
    }

    pub fn restore_framed_delivery(text: &str) -> Result<FramedDelivery, String> {
        if !text.starts_with("<domios ") {
            return Err("persisted agent delivery has no leading frame".into());
        }
        let parsed = codeterm_wire::domios::parse_message(text)
            .ok_or("persisted agent delivery has no valid frame")?;
        let opening_end = text
            .find('>')
            .ok_or("persisted agent frame has no opening tag")?
            + 1;
        Ok(FramedDelivery {
            opening_tag: text[..opening_end].into(),
            body: parsed.body.clone(),
            suffix: parsed.content[parsed.body.len()..].to_string(),
            provenance: InputProvenance::Local,
            direct_local_owner: false,
        })
    }
}

#[derive(Debug, Clone)]
pub struct HumanInput {
    text: String,
    origin: WorkOrigin,
}

impl HumanInput {
    pub fn with_origin(text: impl Into<String>, origin: WorkOrigin) -> Self {
        Self {
            text: text.into(),
            origin,
        }
    }

    pub(crate) fn origin(&self) -> WorkOrigin {
        self.origin
    }

    pub(crate) fn into_string(self) -> String {
        self.text
    }

    pub(crate) fn text(&self) -> &str {
        &self.text
    }

    pub fn composer(text: impl Into<String>) -> Self {
        Self::with_origin(text, WorkOrigin::Owner)
    }

    pub fn local_owner_composer(text: impl Into<String>) -> Self {
        Self::with_origin(text, WorkOrigin::DirectOwner)
    }

    pub fn keystrokes(text: impl Into<String>) -> Self {
        Self::with_origin(text, WorkOrigin::Owner)
    }
}

#[derive(Debug, Clone)]
pub struct LaunchBootstrap(String);

impl LaunchBootstrap {
    pub(crate) fn text(&self) -> &str {
        &self.0
    }

    pub fn new(text: impl Into<String>) -> Self {
        Self(text.into())
    }
}

/// ```compile_fail
/// use codeterm_service_core::service::ServiceContext;
/// fn unframed(svc: &ServiceContext) { svc.send_text("target", "opaque raw text").unwrap(); }
/// ```
#[derive(Debug, Clone)]
pub enum AgentInput {
    Framed(FramedDelivery),
    Human(HumanInput),
    Launch(LaunchBootstrap),
    Shell(ShellInput),
}

impl AgentInput {
    pub fn text(&self) -> std::borrow::Cow<'_, str> {
        match self {
            Self::Framed(frame) => frame.to_message().into(),
            Self::Human(input) => input.text.as_str().into(),
            Self::Launch(input) => input.0.as_str().into(),
            Self::Shell(input) => input.0.as_str().into(),
        }
    }

    pub fn work_origin(&self) -> WorkOrigin {
        match self {
            Self::Framed(frame) if frame.direct_local_owner && frame.provenance.is_local() => {
                WorkOrigin::DirectOwner
            }
            Self::Framed(frame) => frame.provenance.work_origin(),
            Self::Human(input) => input.origin,
            _ => WorkOrigin::Owner,
        }
    }
}

#[derive(Debug, Clone)]
pub struct HumanKeys(Vec<u8>);

impl HumanKeys {
    pub fn new(bytes: impl AsRef<[u8]>) -> Self {
        Self(bytes.as_ref().to_vec())
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.0
    }

    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

#[derive(Debug, Clone)]
pub struct ShellInput(String);

impl crate::service::ServiceContext {
    pub(crate) fn deliver_runtime_framed_input(
        &self,
        tab_id: &str,
        frame: &FramedDelivery,
        delivery_token: Option<&str>,
    ) -> Result<(super::Delivery, bool), String> {
        self.require_admitted_input_allowed(tab_id, None)?;
        self.require_managed_delivery_allowed(tab_id, None)?;
        let (token, dedup_hit) = match delivery_token.map(str::trim).filter(|t| !t.is_empty()) {
            Some(token) => {
                let key = format!("runtime-envelope:{token}");
                let hit = self
                    .pending_delivery_payloads
                    .user_sends
                    .runtime_envelope_id(tab_id, &key)?
                    .is_some();
                (token.to_string(), hit)
            }
            None => (format!("bridge-{}", uuid::Uuid::new_v4().simple()), false),
        };
        let delivery = crate::service::agent_runtime::transport::send_envelope(
            self, tab_id, frame, &token, None,
        )?;
        Ok((delivery, dedup_hit))
    }

    pub(crate) fn deliver_framed_input(
        &self,
        tab_id: &str,
        frame: FramedDelivery,
    ) -> Result<(), String> {
        if self.tab_chat_backing(tab_id).is_some() {
            if crate::service::agent_runtime::requested_for_tab(self, tab_id) {
                return match self.deliver_runtime_framed_input(tab_id, &frame, None)? {
                    (super::Delivery::Unconfirmed { .. }, false) => {
                        log::warn!("[framed-input] tab={tab_id} state=submit_unconfirmed");
                        Ok(())
                    }
                    _ => Ok(()),
                };
            }
            return self
                .chatbackend_tab_send(tab_id, &AgentInput::Framed(frame))
                .or_else(|error| {
                    if crate::service::delivery_error::DeliveryError::from_opaque(
                        tab_id,
                        error.clone(),
                    )
                    .bytes_written()
                    {
                        log::warn!("[framed-input] tab={tab_id} state=submit_unconfirmed");
                        Ok(())
                    } else {
                        Err(error)
                    }
                });
        }
        let text = frame.to_message();
        self.deliver_agent_payload(
            tab_id,
            super::AgentDeliveryPayload {
                durable_delivery: None,
                trace_id: None,
                transport: frame,
                observer: None,
                idempotency_key: None,
                expected_pty_id: None,
                expected_session_id: None,
                expected_binding_nonce: None,
            },
            &text,
        )
        .map(|_| ())
    }

    pub fn programmatic_input(&self, tab_id: &str, body: &str) -> AgentInput {
        if self.tab_has_agent_identity(tab_id) || self.tab_chat_backing(tab_id).is_some() {
            AgentInput::Framed(
                Messenger::from(super::MessageEnvelope::default()).framed_delivery(body),
            )
        } else {
            AgentInput::Shell(ShellInput(body.into()))
        }
    }
}

impl<'de> Deserialize<'de> for FramedDelivery {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "transport", rename = "routed_frame")]
        struct StoredFrame {
            opening_tag: String,
            body: String,
            suffix: String,
            #[serde(default)]
            provenance: InputProvenance,
        }
        let stored = StoredFrame::deserialize(deserializer)?;
        let frame = Self {
            opening_tag: stored.opening_tag,
            body: stored.body,
            suffix: stored.suffix,
            provenance: stored.provenance,
            direct_local_owner: false,
        };
        if !frame.opening_tag.starts_with("<domios ") {
            return Err(<D::Error as serde::de::Error>::custom(
                "stored agent payload has no leading frame",
            ));
        }
        codeterm_wire::domios::parse_message(&frame.to_message()).ok_or_else(|| {
            <D::Error as serde::de::Error>::custom("stored agent payload has no valid frame")
        })?;
        Ok(frame)
    }
}

#[cfg(test)]
mod tests;
