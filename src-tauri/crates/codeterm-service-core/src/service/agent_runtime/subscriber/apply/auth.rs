use super::*;

pub(super) fn declared(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    authentication: &RuntimeAuthentication,
) {
    let auth = match authentication.state {
        RuntimeAuthenticationState::Authenticated => RuntimeAuthState::SignedIn,
        RuntimeAuthenticationState::NeedsAuth => RuntimeAuthState::SignedOut,
        _ => RuntimeAuthState::Unknown,
    };
    *session.auth.lock() = auth.clone();
    if auth == RuntimeAuthState::SignedIn {
        super::super::super::login::required::authenticated(svc, session);
    }
    engine::publish(svc, &context.tab_id, session);
}

pub(super) fn native(
    svc: &ServiceContext,
    session: &Arc<Session>,
    context: &RuntimeContext,
    at: u64,
    state: RuntimeAuthState,
    billing_mode: Option<codeterm_usage::contract::BillingMode>,
    detail: Option<String>,
) -> bool {
    super::super::super::projections::billing(svc, session, billing_mode.unwrap_or_default(), at);
    let authority = super::super::super::login::parse_runtime_auth_authority(
        svc,
        session,
        &state,
        billing_mode,
        detail.as_deref(),
    );
    let authority_changed = {
        let mut login = session.login.lock();
        let changed = login.auth_authority != authority;
        if let Some(authority) = authority.as_ref() {
            super::super::super::login::account::observe(&mut login, authority);
            login.auth_authority_seq = login.auth_authority_seq.saturating_add(1);
        }
        if authority.is_some() {
            if let Some(check) = super::super::super::login::shareable_check(detail.as_deref()) {
                login.shared_check = Some(check);
            }
        }
        login.auth_authority = authority;
        changed
    };
    let previous = std::mem::replace(&mut *session.auth.lock(), state.clone());
    if state == RuntimeAuthState::SignedIn {
        super::super::super::login::required::authenticated(svc, session);
    }
    let loaded = session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire);
    if super::super::super::provider_commands::models_may_differ(
        &previous,
        &state,
        authority_changed,
        loaded,
    ) {
        super::super::super::provider_commands::refresh_models(svc, session);
    }
    let mut changed = false;
    if state == RuntimeAuthState::SignedIn && previous == RuntimeAuthState::SignedOut {
        if loaded {
            if let Some(thread) = &context.thread_id {
                session.state.lock().load(context.epoch, thread);
            }
        } else {
            session.state.lock().phase = RuntimePhase::Loading;
        }
        engine::publish(svc, &context.tab_id, session);
        changed = true;
    } else if authority_changed && state != RuntimeAuthState::SignedOut {
        engine::publish(svc, &context.tab_id, session);
        changed = true;
    }
    if state == RuntimeAuthState::SignedOut {
        log::debug!(
            "[runtime-auth] tab={} sign-in pending (authority_present={})",
            context.tab_id,
            session.login.lock().auth_authority.is_some()
        );
        session
            .state
            .lock()
            .degrade(context.epoch, &RuntimeFailure::SignInRequired);
        engine::publish(svc, &context.tab_id, session);
        changed = true;
    }
    changed
}
