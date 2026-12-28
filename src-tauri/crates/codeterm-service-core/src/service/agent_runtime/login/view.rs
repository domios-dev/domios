use super::*;

pub(super) fn binding(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    account: &str,
) -> Result<LoginBinding, String> {
    let (nonce, thread) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab).ok_or("Sign-in tab unavailable")?;
        if target
            .restorable_launch
            .account_id
            .as_deref()
            .unwrap_or("default")
            != account
            || target
                .agent_type
                .as_deref()
                .is_some_and(|id| id != provider)
        {
            return Err("The sign-in belongs to a different account".into());
        }
        (
            target.session_binding_nonce.clone().unwrap_or_default(),
            target.agent_session_id.clone(),
        )
    };
    let epoch = engine::for_tab(tab)
        .filter(|session| {
            session.provider == provider
                && *session.account.lock() == account
                && !session.gate.is_closed()
        })
        .and_then(|session| {
            let context = session.context.lock();
            (context.binding_nonce == nonce).then_some(context.epoch)
        })
        .unwrap_or(0);
    Ok(build_login_binding(
        svc,
        tab,
        provider,
        Some(account),
        thread.as_deref(),
        &nonce,
        epoch,
    ))
}
