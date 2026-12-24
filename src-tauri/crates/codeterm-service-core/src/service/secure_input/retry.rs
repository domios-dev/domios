//! Tells a person's own refusal from a failed delivery, and opens a new field after a failure.

use super::{
    SecureInputConsumer, SecureInputCreateParams, SecureInputError, SecureInputRegistry,
    SecureInputRequestView, SecureInputStatus,
};

pub(super) const CODE_OWNER_REFUSED: &str = "owner_refused";
pub(super) const CODE_REQUESTER_CANCELLED: &str = "requester_cancelled";
pub(super) const CODE_ALREADY_EXISTS: &str = "already_exists";

/// A sign-in step is bound to one live login, and an existing name needs a replace request, so
/// neither can succeed by entering the value again.
fn can_retry(view: &SecureInputRequestView) -> bool {
    view.status == SecureInputStatus::Refused
        && view.retried_as.is_none()
        && !matches!(view.consumer, SecureInputConsumer::ProviderLogin { .. })
        && !matches!(
            view.refusal_code.as_deref(),
            Some(CODE_OWNER_REFUSED | CODE_REQUESTER_CANCELLED | CODE_ALREADY_EXISTS)
        )
}

impl SecureInputRegistry {
    /// Opens a new request for the same target after a proven failed delivery. The value is
    /// never retained, so the owner enters it again.
    pub fn retry(
        &self,
        request_id: &str,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let mut inner = self.inner.lock();
        let source = inner
            .requests
            .get(request_id)
            .map(|entry| entry.view.clone())
            .ok_or_else(|| {
                SecureInputError::NotFound(
                    "This request is gone. Ask the agent for a new one.".into(),
                )
            })?;
        if !can_retry(&source) {
            return Err(SecureInputError::Conflict(
                "This request can't be tried again. Ask the agent for a new one.".into(),
            ));
        }
        let ttl_secs = source.expires_at_ms.saturating_sub(source.created_at_ms) / 1000;
        let created = Self::create_locked(
            &mut inner,
            SecureInputCreateParams {
                target_installation_id: source.target_installation_id,
                target_machine_name: source.target_machine_name,
                is_remote: source.is_remote,
                consumer: source.consumer,
                kind: source.kind,
                reason: source.reason,
                requester_tab_id: source.requester_tab_id,
                requester_peer_id: source.requester_peer_id,
                ttl_secs: Some(ttl_secs),
                plugin_input: source.plugin_input,
                browser_action: None,
                target_profile: source.target_profile,
                awaiting_owner_start: false,
                owner_start_methods: None,
                vault_destination: source.vault_destination,
                vault_access_managed_by_backend: !source.allow_agent_access_toggle
                    && source.default_agent_access,
            },
            now,
        )?;
        if let Some(entry) = inner.requests.get_mut(request_id) {
            entry.view.retried_as = Some(created.request_id.clone());
        }
        Ok(created)
    }
}
