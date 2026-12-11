use codeterm_types::agent::chat_types::ChatAttachment;
use serde::{Deserialize, Serialize};

pub const MAX_INBOUND_CLAIMS: usize = 32;
pub const MAX_INBOUND_BYTES: usize = 32 * 1024;
pub const MAX_INBOUND_ID_BYTES: usize = 4096;
pub const MAX_INBOUND_ATTACHMENTS: usize = 16;
pub const MAX_INBOUND_ATTACHMENT_BYTES: usize = 8 * 1024 * 1024;

pub fn attachment_data_bytes(attachments: &[ChatAttachment]) -> usize {
    attachments
        .iter()
        .filter_map(|item| item.data.as_deref().map(str::len))
        .fold(0usize, usize::saturating_add)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboundBoundaryKind {
    DomiosResult,
    Idle,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundBoundaryIdentity {
    pub session_id: String,
    pub binding_nonce: String,
    pub boundary_id: String,
    pub run: u64,
    pub round: u32,
    pub kind: InboundBoundaryKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_id: Option<String>,
}

impl InboundBoundaryIdentity {
    pub fn valid(&self) -> bool {
        let id = |value: &str| !value.is_empty() && value.len() <= MAX_INBOUND_ID_BYTES;
        id(&self.session_id)
            && id(&self.binding_nonce)
            && id(&self.boundary_id)
            && self.run > 0
            && self.run <= 9_007_199_254_740_991
            && match self.kind {
                InboundBoundaryKind::DomiosResult => {
                    self.call_id.as_deref().is_some_and(id)
                        && self.result_id.as_deref().is_some_and(id)
                }
                InboundBoundaryKind::Idle => {
                    self.round == 0 && self.call_id.is_none() && self.result_id.is_none()
                }
            }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboundBoundaryReady {
    Ready,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InboundBoundary {
    #[serde(flatten)]
    pub identity: InboundBoundaryIdentity,
    pub state: InboundBoundaryReady,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundBoundaryClaim {
    pub send_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ChatAttachment>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumeInboundBoundary {
    pub binding_nonce: String,
    pub boundary_id: String,
    pub run: u64,
    pub round: u32,
    pub kind: InboundBoundaryKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_id: Option<String>,
    pub claims: Vec<InboundBoundaryClaim>,
}

impl ConsumeInboundBoundary {
    pub fn new(identity: &InboundBoundaryIdentity, claims: Vec<InboundBoundaryClaim>) -> Self {
        Self {
            binding_nonce: identity.binding_nonce.clone(),
            boundary_id: identity.boundary_id.clone(),
            run: identity.run,
            round: identity.round,
            kind: identity.kind.clone(),
            call_id: identity.call_id.clone(),
            result_id: identity.result_id.clone(),
            claims,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboundBoundaryState {
    Consumed,
    Released,
    RefusedBeforeAcceptance,
    Unknown,
    Ready,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundBoundaryReceipt {
    #[serde(flatten)]
    pub identity: InboundBoundaryIdentity,
    pub send_ids: Vec<String>,
    pub state: InboundBoundaryState,
}
