use super::*;

tokio::task_local! { static INITIALIZING: String; }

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
