use super::*;

tokio::task_local! { static INITIALIZING: String; }

pub(in crate::service::agent_runtime) async fn wake_for_login(
    svc: &ServiceContext,
    tab: &str,
) -> Result<(), String> {
    if !super::super::requested_for_tab(svc, tab) {
        return Ok(());
    }
    let expected = svc
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Sign-in tab unavailable")?;
    if !expected.frozen {
        return Ok(());
    }
    let owner = svc.clone();
    let target = tab.to_owned();
    codeterm_plugin::js_runtime::spawn_blocking(move || {
        crate::service::lazy_restore::wake_with(&owner, &target, false, |id, _| {
            super::super::authority::restore_login_restart(&owner, &expected)?;
            match crate::async_runtime::block_on(
                INITIALIZING.scope(id.to_owned(), ensure(&owner, id)),
            ) {
                Ok(_) | Err(RuntimeFailure::SignInRequired) => Ok(()),
                Err(error) => Err(error.to_string()),
            }
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(in crate::service::agent_runtime) async fn ensure_for_login(
    svc: &ServiceContext,
    tab: &str,
) -> Result<Arc<Session>, RuntimeFailure> {
    INITIALIZING.scope(tab.to_owned(), ensure(svc, tab)).await
}

pub async fn with_login_initialization<T>(
    tab: &str,
    request: impl std::future::Future<Output = T>,
) -> T {
    INITIALIZING.scope(tab.to_owned(), request).await
}

pub async fn retry_login_retirement(svc: &ServiceContext, tab: &str) -> Result<bool, String> {
    super::super::login::retry_retirement(svc, tab).await
}

pub(super) fn initializing(tab: &str) -> bool {
    INITIALIZING
        .try_with(|expected| expected == tab)
        .unwrap_or(false)
}
