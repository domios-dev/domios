use super::{
    expire_stale_locked, sanitize_detail, SecureInputBrowserAction, SecureInputConsumer,
    SecureInputError, SecureInputRegistry, SecureInputRequestView, SecureInputStatus,
};

impl SecureInputRegistry {
    /// Atomically claims an unstarted remote `ProviderLogin` request BEFORE any remote start
    /// request is sent to target peer B, preventing concurrent owner clicks, cancellation races,
    /// and duplicate remote starts.
    pub fn claim_provider_login_start(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        let entry = inner.requests.get_mut(request_id).ok_or_else(|| {
            SecureInputError::NotFound(format!("Secure input request '{request_id}' not found"))
        })?;
        if let Some(expected) = expected_installation_id {
            if entry.view.target_installation_id != expected {
                return Err(SecureInputError::Conflict(
                    "Secure input request target machine mismatch".into(),
                ));
            }
        }
        if entry.in_flight || entry.view.status == SecureInputStatus::Submitting {
            return Err(SecureInputError::Conflict(
                "Provider sign-in start is already in flight".into(),
            ));
        }
        if entry.view.status != SecureInputStatus::Pending {
            return Err(SecureInputError::Conflict(format!(
                "Secure input request is already {:?}",
                entry.view.status
            )));
        }
        if !entry.view.is_remote || !entry.view.awaiting_owner_start {
            return Err(SecureInputError::Conflict(
                "Provider sign-in does not require owner start authorization".into(),
            ));
        }
        if !matches!(
            entry.view.consumer,
            SecureInputConsumer::ProviderLogin {
                provider_id: Some(_),
                ..
            }
        ) {
            return Err(SecureInputError::BadRequest(
                "Only scoped remote provider-login requests can be started".into(),
            ));
        }
        entry.in_flight = true;
        entry.view.status = SecureInputStatus::Submitting;
        Ok(entry.view.clone())
    }

    /// Completes a claimed owner-authorized remote start by binding B's fresh
    /// `(login_id, nonce, epoch)` and transitioning the request back to `Pending` for code entry.
    #[allow(clippy::too_many_arguments)]
    pub fn finish_claimed_provider_login_start(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        started_account: Option<String>,
        login_id: String,
        nonce: String,
        epoch: u64,
        method_id: Option<String>,
        browser_action: Option<SecureInputBrowserAction>,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        let entry = inner.requests.get_mut(request_id).ok_or_else(|| {
            SecureInputError::NotFound(format!("Secure input request '{request_id}' not found"))
        })?;
        if let Some(expected) = expected_installation_id {
            if entry.view.target_installation_id != expected {
                return Err(SecureInputError::Conflict(
                    "Secure input request target machine mismatch".into(),
                ));
            }
        }
        if !entry.in_flight || entry.view.status != SecureInputStatus::Submitting {
            return Err(SecureInputError::Conflict(
                "Provider sign-in start claim is no longer active".into(),
            ));
        }
        let SecureInputConsumer::ProviderLogin {
            account,
            login_id: slot_login_id,
            nonce: slot_nonce,
            epoch: slot_epoch,
            method_id: slot_method,
            ..
        } = &mut entry.view.consumer
        else {
            return Err(SecureInputError::BadRequest(
                "Only provider-login requests can be started".into(),
            ));
        };
        if let Some(acc) = started_account.filter(|s| !s.trim().is_empty()) {
            *account = Some(acc);
        }
        *slot_login_id = Some(login_id);
        *slot_nonce = Some(nonce);
        *slot_epoch = Some(epoch);
        if let Some(m) = method_id.filter(|s| !s.trim().is_empty()) {
            *slot_method = Some(m);
        }
        entry
            .view
            .consumer
            .validate()
            .and_then(|()| entry.view.consumer.validate_remote_requirements())
            .map_err(SecureInputError::BadRequest)?;
        entry.in_flight = false;
        entry.view.status = SecureInputStatus::Pending;
        entry.view.awaiting_owner_start = false;
        entry.view.owner_start_methods = None;
        entry.view.browser_action = browser_action;
        Ok(entry.view.clone())
    }

    /// Settles a claimed owner-authorized start as `Delivered` when target B confirms the
    /// exact scoped account is already signed in (skipping sign-in).
    pub fn complete_claimed_already_authenticated(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        detail: &str,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        self.settle_claimed_start(
            request_id,
            expected_installation_id,
            SecureInputStatus::Delivered,
            detail,
            now,
        )
    }

    /// Settles a claimed owner-authorized start as `Refused` when target B definitively refused
    /// before starting login; prevents replay of a stale or rejected request.
    pub fn abort_claimed_provider_login_start_refused(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        detail: &str,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        self.settle_claimed_start(
            request_id,
            expected_installation_id,
            SecureInputStatus::Refused,
            detail,
            now,
        )
    }

    /// Settles a claimed owner-authorized start as `Uncertain` when transport/timeout/5xx left
    /// the remote side effect unknown; prevents replaying a potentially started login on B.
    pub fn mark_claimed_provider_login_start_uncertain(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        detail: &str,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        self.settle_claimed_start(
            request_id,
            expected_installation_id,
            SecureInputStatus::Uncertain,
            detail,
            now,
        )
    }

    fn settle_claimed_start(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
        status: SecureInputStatus,
        detail: &str,
        now: u64,
    ) -> Result<SecureInputRequestView, SecureInputError> {
        let mut inner = self.inner.lock();
        expire_stale_locked(&mut inner, now);
        let entry = inner.requests.get_mut(request_id).ok_or_else(|| {
            SecureInputError::NotFound(format!("Secure input request '{request_id}' not found"))
        })?;
        if let Some(expected) = expected_installation_id {
            if entry.view.target_installation_id != expected {
                return Err(SecureInputError::Conflict(
                    "Secure input request target machine mismatch".into(),
                ));
            }
        }
        if !entry.in_flight || entry.view.status != SecureInputStatus::Submitting {
            return Err(SecureInputError::Conflict(
                "Provider sign-in start claim is no longer active".into(),
            ));
        }
        entry.in_flight = false;
        entry.view.status = status;
        entry.view.awaiting_owner_start = false;
        entry.view.owner_start_methods = None;
        entry.view.browser_action = None;
        entry.view.reason_detail = Some(sanitize_detail(detail));
        Ok(entry.view.clone())
    }
}
