use super::*;

const FIELDS: &[&str] = &[
    "startId",
    "login",
    "loginBinding",
    "loginIdentity",
    "codeSubmission",
    "loginCodeInput",
    "loginProviderName",
    "loginChoices",
    "loginMethods",
];

pub(super) fn redact(state: &mut Value) {
    if let Some(login) = state.get_mut("login").and_then(Value::as_object_mut) {
        login.retain(|field, _| {
            matches!(
                field.as_str(),
                "status" | "loginId" | "method" | "choice" | "expiresAtMs" | "codeInput"
            )
        });
    }
    if let Some(submission) = state
        .get_mut("codeSubmission")
        .and_then(Value::as_object_mut)
    {
        submission.retain(|field, _| matches!(field.as_str(), "status" | "loginId"));
    }
}

pub(super) fn public_part(state: &Value) -> Value {
    let mut part = json!({});
    for field in FIELDS {
        if let Some(value) = state.get(*field) {
            part[*field] = value.clone();
        } else if matches!(
            *field,
            "login" | "loginBinding" | "loginIdentity" | "codeSubmission" | "startId"
        ) {
            part[*field] = Value::Null;
        }
    }
    redact(&mut part);
    part
}

fn matches(target: &crate::multiplexer::types::Tab, patch: &Value) -> bool {
    let Ok(binding) = serde_json::from_value::<LoginBinding>(patch["loginBinding"].clone()) else {
        return false;
    };
    binding.tab_id.as_deref() == Some(target.id.as_str())
        && (binding.provider_id == target.agent_type
            || (target.agent_type.is_none()
                && target.tab_type == crate::multiplexer::types::TabType::Choice))
        && binding.account.as_deref().unwrap_or("default")
            == target
                .restorable_launch
                .account_id
                .as_deref()
                .unwrap_or("default")
        && binding.nonce == target.session_binding_nonce.as_deref().unwrap_or_default()
        && binding.session_id == target.agent_session_id
}

pub(super) fn merge_latest(target: &crate::multiplexer::types::Tab, state: &mut Value) {
    if let Some(patch) = identity::latest_public(&target.id).filter(|patch| matches(target, patch))
    {
        for field in FIELDS {
            if let Some(value) = patch.get(*field) {
                state[*field] = value.clone();
            }
        }
    }
    redact(state);
}

pub(super) fn publish(svc: &ServiceContext, tab: &str, private: &Value) {
    let patch = public_part(private);
    #[cfg(any(test, feature = "test-support"))]
    engine::expected_launch_commit(svc, "login_view_before_commit");
    let session = engine::for_tab(tab);
    let _publication = session
        .as_ref()
        .map(|session| session.publish_commit.lock());
    let (nonce, state) = {
        let mut mux = svc.mux.write();
        let Some(target) = mux.get_tab_mut(tab) else {
            return;
        };
        let current = engine::for_tab(tab);
        if !match (&session, &current) {
            (None, None) => true,
            (Some(expected), Some(current)) => Arc::ptr_eq(expected, current),
            _ => false,
        } {
            return;
        }
        if !matches(target, &patch) || !identity::is_current(tab, &patch["loginIdentity"]) {
            return;
        }
        let mut state = target.agent_runtime_state.clone().unwrap_or_else(|| {
            json!({
            "state":private.get("state").cloned().unwrap_or_else(|| json!("unloaded")),
            "epoch":private.get("epoch").cloned().unwrap_or_else(|| json!(0)),
            "auth":private.get("auth").cloned().unwrap_or(Value::Null)})
        });
        let previous = public_part(&state);
        for field in FIELDS {
            if let Some(value) = patch.get(*field) {
                state[*field] = value.clone();
            }
        }
        if previous == public_part(&state) {
            return;
        }
        target.agent_runtime_state = Some(state.clone());
        (target.session_binding_nonce.clone(), state)
    };
    svc.notify_event(
        "agent-runtime-state",
        json!({"tab_id":tab,"session_binding_nonce":nonce,"state":state}),
    );
}

#[cfg(test)]
mod tests;
