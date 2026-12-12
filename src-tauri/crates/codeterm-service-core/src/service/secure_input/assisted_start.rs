use super::{
    expire_stale_locked, SecureInputBrowserAction, SecureInputConsumer, SecureInputError,
    SecureInputRegistry, SecureInputRequestView, SecureInputStatus,
};

impl SecureInputRegistry {
    /// Binds a freshly owner-started provider sign-in `(login_id, nonce, epoch)` onto a pending
    /// `awaiting_owner_start` request in place, keeping the same `request_id`.
    #[allow(clippy::too_many_arguments)]
    pub fn bind_started_provider_login(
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
        if entry.in_flight || entry.view.status != SecureInputStatus::Pending {
            return Err(SecureInputError::Conflict(
                "Secure input request is no longer pending".into(),
            ));
        }
        if !entry.view.awaiting_owner_start {
            return Err(SecureInputError::Conflict(
                "Provider sign-in has already started for this request".into(),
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
        entry.view.awaiting_owner_start = false;
        entry.view.browser_action = browser_action;
        Ok(entry.view.clone())
    }

    /// Marks an `awaiting_owner_start` request completed without changing login state when the
    /// target machine reports it is already authenticated for the selected scope.
    pub fn complete_already_authenticated(
        &self,
        request_id: &str,
        expected_installation_id: Option<&str>,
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
        if entry.in_flight || entry.view.status != SecureInputStatus::Pending {
            return Err(SecureInputError::Conflict(
                "Secure input request is no longer pending".into(),
            ));
        }
        entry.view.status = SecureInputStatus::Delivered;
        entry.view.awaiting_owner_start = false;
        entry.view.browser_action = None;
        entry.view.reason_detail = Some(detail.to_owned());
        Ok(entry.view.clone())
    }
}
