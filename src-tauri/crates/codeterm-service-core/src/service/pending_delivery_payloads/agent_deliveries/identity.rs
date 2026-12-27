use super::*;
use sha2::{Digest, Sha256};

pub(super) fn delayed_id(key: &str) -> String {
    let digest = Sha256::digest(format!("delayed-envelope:{key}").as_bytes());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).to_string()
}

impl AgentDeliveryStore {
    pub(crate) fn delayed_envelope_owner(
        &self,
        tab: &str,
        key: &str,
    ) -> Result<Option<(crate::service::chat_send_transaction::ChatSendStatus, bool)>, String> {
        let id = self
            .records(tab)?
            .into_iter()
            .find(|record| record.idempotency_key.as_deref() == Some(key))
            .map(|record| record.id)
            .unwrap_or_else(|| delayed_id(key));
        self.inspect_owned_with_liveness(tab, &id)
    }
}
