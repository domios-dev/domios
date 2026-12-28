use super::*;

pub(super) fn admit_start(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    account: &str,
    request: &mut LoginRequest,
) -> Result<(), String> {
    if request.code.is_some()
        || !matches!(
            request.action.as_deref(),
            None | Some("start" | "replace" | "api_key" | "terminal")
        )
    {
        return Err("This sign-in has ended. Start again.".into());
    }
    let expected = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Sign-in tab unavailable")?;
    if expected.agent_type.as_deref() != Some(provider)
        || expected
            .restorable_launch
            .account_id
            .as_deref()
            .unwrap_or("default")
            != account
    {
        return Err("The sign-in belongs to a different account".into());
    }
    super::starts::bind_new_start(request, &binding(svc, tab, provider, account)?, false)?;
    super::super::authority::restore_login_restart(svc, &expected)
}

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
